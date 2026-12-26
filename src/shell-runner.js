import { lstatSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isAbsolute, resolve } from 'node:path'
import { archive } from './ingress.js'
import { realPath, samePath, session, CAP, state } from './shadow.js'

import { safeReadOrTest, targetedRead } from './commands.js'
import { ingressPolicy } from './session-policy.js'
export { safeReadOrTest, targetedRead }

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
function catSize(cwd, args) {
  let bytes = 0, flags = true
  for (const file of args) {
    if (file === '-') return
    if (flags && file === '--') { flags = false; continue }
    if (flags && file.startsWith('-')) continue
    try {
      const st = lstatSync(resolve(cwd,file))
      if (!st.isFile()) return
      bytes += st.size
    } catch { return }
  }
  return bytes
}

function foreground(cmd, cwd, minBytes) {
  if (/(?:^|[;&|()\s])(?:sudo|vim?|nvim|nano|emacs|less|more|top|htop|man|watch|ssh|scp|sftp|tmux|screen|lldb|gdb|pdb)(?=$|[;&|()\s])/.test(cmd) ||
      /(?:^|[;&|()\s])(?:nohup|disown)\b/.test(cmd) ||
      /http\.server|\bvite(?:\s+dev|\s*$)|\bnext\s+dev\b|webpack-dev-server/.test(cmd)) return false

  // Recognize top-level background operators without evaluating shell input.
  // Only stat literal cat operands. Never expand variables or run substitutions.
  let quote = '', compound = false, literal = true, word = ''
  const words = []
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], next = cmd[i+1]
    if (c === '\\' && quote !== "'") {
      if (!next) return false
      if (next === '\n') { i++; continue }
      if (quote === '"' && !/["\\$\x60]/.test(next)) word += c
      word += cmd[++i]
    } else if (quote) {
      if (c === quote) quote = ''
      else {
        if (quote === '"' && (c === '$' || c === '\x60')) literal = false
        if (quote === '"' && (c === '\x60' || (c === '$' && next === '('))) compound = true
        word += c
      }
    } else if (c === "'" || c === '"') quote = c
    else if (c === ' ' || c === '\t') {
      if (word) words.push(word)
      word = ''
    } else if (c === '&') {
      if (next !== '&' && next !== '>') return false
      if (next === '&') compound = true
      literal = false
      i++
    } else if ((c === '>' || c === '<') && next === '&') {
      literal = false
      i++
    } else {
      if (/[;|()\n\x60]/.test(c)) compound = true
      if (/[<>$*?[\]{}~]/.test(c)) literal = false
      word += c
    }
  }
  if (quote) return false
  if (compound) return true
  if (word) words.push(word)
  const [name, ...args] = words
  if (/^(?:pwd|true|false|sleep|mkdir|rmdir|rm|mv|cp|chmod|touch)$/.test(name)) return false
  if (!args.length && /^(?:python3?|node)$/.test(name)) return false
  if (name === 'tail' && args.some(a => /^(-[a-zA-Z]*[fF]|--follow)/.test(a))) return false
  if (literal && name === 'cat') {
    if (args.includes('-') || catSize(cwd || process.cwd(),args) <= minBytes) return false
  }
  return true
}

export function rewrite(home,x,s=state(home,x.session_id),win=process.platform==='win32') {
  const cmd = x.tool_input?.command
  if (s.disabled || s.frozen || x.tool_name !== 'Bash' || typeof cmd !== 'string' ||
      cmd.length > 24000 || !cmd.trim() || cmd.includes('\0') || x.tool_input.tty || x.tool_input.run_in_background ||
      /(?:codex-live-compact|live-compact\/|shell-runner\.js|\/dev\/tty)/i.test(cmd)) return
  // EncodedCommand expands UTF-16 input past Windows' process command limit.
  if (win && Buffer.byteLength(cmd,'utf16le')>23000) return
  const minBytes = 4 * ingressPolicy(s,false,{pureRead:targetedRead(cmd)}).threshold
  const eligible = args => {
    if (!x.cwd) return true
    const size = catSize(x.cwd,args)
    return size > minBytes && size <= CAP
  }
  const approval = x.permission_mode === 'bypassPermissions'
    ? foreground(cmd.trim(),x.cwd,minBytes) && 'allow'
    : safeReadOrTest(cmd,eligible,win)
  if (!approval) return
  const runner = fileURLToPath(new URL('shell-runner.js', import.meta.url))
  const argv = [process.execPath,runner,home,session(x.session_id)]
  const command = win
    ? '& '+[...argv,Buffer.from(cmd).toString('base64')].map(a=>"'"+a.replaceAll("'","''")+"'").join(' ')
    : [...argv,cmd].map(quote).join(' ')
  return {permissionDecision:approval,updatedInput:{command}}
}

export function shellCommand(cmd,win=process.platform==='win32') {
  if (!win) return [isAbsolute(process.env.SHELL || '') ? process.env.SHELL : '/bin/sh',['-c',cmd]]
  const script = "$ProgressPreference = 'SilentlyContinue'\n"+cmd+"\n$success = $?\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (!$success) { exit 1 }"
  return ['powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')]]
}

export async function run(home, id, cmd) {
  session(id)
  const [shell,args] = shellCommand(cmd)
  const child = spawn(shell, args, { stdio: ['inherit','pipe','pipe'] })
  const forwards = new Map()
  for (const sig of process.platform==='win32' ? ['SIGINT','SIGTERM'] : ['SIGINT','SIGTERM','SIGHUP','SIGQUIT']) {
    const fn = () => child.kill(sig)
    forwards.set(sig,fn)
    process.on(sig,fn)
  }
  let chunks = [], size = 0, streaming = false
  const flush = () => {
    for (const [out,buf] of chunks) out.write(buf)
    chunks = []
  }
  for (const [pipe,out] of [[child.stdout,process.stdout],[child.stderr,process.stderr]]) {
    pipe.on('data', buf => {
      size += buf.length
      if (size > CAP && !streaming) { streaming = true; flush() }
      if (streaming) {
        if (!out.write(buf)) { pipe.pause(); out.once('drain', () => pipe.resume()) }
      } else chunks.push([out,buf])
    })
  }
  let drain
  const [code, signal] = await new Promise((resolve,reject) => {
    child.once('error',reject)
    child.once('close', (...v) => resolve(v))
    // A descendant can keep both pipes open after the foreground shell exits.
    child.once('exit', (code,signal) => {
      drain = setTimeout(() => {
        for (const pipe of [child.stdout,child.stderr]) {
          pipe.unref?.()
          pipe.destroy()
        }
        resolve([code,signal])
      },200)
    })
  }).finally(() => {
    clearTimeout(drain)
    for (const [sig,fn] of forwards) process.off(sig,fn)
  })
  if (signal) { flush(); process.kill(process.pid, signal); return }
  let result
  if (!streaming && size) {
    try {
      const bytes = Buffer.concat(chunks.map(([,b]) => b))
      const stderr = chunks.filter(([out]) => out === process.stderr).slice(-2).map(([,b])=>b.toString()).join('').slice(-700)
      result = archive(home, id, bytes, { code, stderr, pureRead:targetedRead(cmd) })
    } catch { /* Full output is the fallback, never run the command twice. */ }
  }
  if (result) process.stdout.write(result.sample)
  else flush()
  process.exitCode = code
}
if (process.argv[1] && samePath(realPath(process.argv[1]), fileURLToPath(import.meta.url))) {
  await run(process.argv[2], process.argv[3], process.platform==='win32' ? Buffer.from(process.argv[4],'base64').toString() : process.argv[4])
}
