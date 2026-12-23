import { realpathSync, lstatSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isAbsolute, resolve } from 'node:path'
import { archive } from './ingress.js'
import { session, CAP } from './shadow.js'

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

// Rewrites include an explicit allow. Keep approval modes on a separate,
// positive list with no shell syntax, pager, stdin or pipelines.
function simpleRead(cmd, cwd) {
  if (!/^[a-zA-Z0-9_./:=,@%+ -]+$/.test(cmd) || /(?:live-compact|shell-runner|\/dev\/|\/proc\/)/i.test(cmd)) return false
  const [name, ...args] = cmd.trim().split(/ +/)
  if (!args.length || args.includes('-') || args.some(a => /^(-f|--follow|--pager|--pre|--exec)/.test(a))) return
  if (name === 'cat') {
    if (!cwd) return args.some(a => !a.startsWith('-'))
    const bytes = catSize(cwd,args)
    return bytes >= 5200 && bytes <= CAP
  } else if (name === 'git') {
    if (!['diff','show','log'].includes(args[0]) || args.some(a => a.startsWith('-') && !/^(?:--(?:stat|name-only|oneline|cached|staged|no-color|patch|no-ext-diff|no-textconv)|-[0-9]+|--)$/.test(a))) return
  } else if (name === 'rg') {
    if (args.filter(a => !a.startsWith('-')).length < 2 ||
        args.some(a => a.startsWith('-') && !/^(?:-[niwF]+|--(?:hidden|no-heading|files-with-matches)|--)$/.test(a))) return
  } else if (name === 'ls') {
    if (!args.includes('-R')) return
  } else return false
  return true
}

function foreground(cmd, cwd) {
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
    if (args.includes('-') || catSize(cwd || process.cwd(),args) < 5200) return false
  }
  return true
}

export function rewrite(home, x) {
  const cmd = x.tool_input?.command
  if (process.platform === 'win32' || x.tool_name !== 'Bash' || typeof cmd !== 'string' ||
      cmd.length > 24000 || !cmd.trim() || cmd.includes('\0') || x.tool_input.tty || x.tool_input.run_in_background ||
      /(?:codex-live-compact|live-compact\/|shell-runner\.js|\/dev\/tty)/i.test(cmd)) return
  if (x.permission_mode === 'bypassPermissions' ? !foreground(cmd.trim(),x.cwd) : !simpleRead(cmd,x.cwd)) return
  const runner = fileURLToPath(new URL('shell-runner.js', import.meta.url))
  return [process.execPath,runner,home,session(x.session_id),cmd].map(quote).join(' ')
}

export async function run(home, id, cmd) {
  session(id)
  const shell = isAbsolute(process.env.SHELL || '') ? process.env.SHELL : '/bin/sh'
  const child = spawn(shell, ['-c', cmd], { stdio: ['inherit','pipe','pipe'] })
  const forwards = new Map()
  for (const sig of ['SIGINT','SIGTERM','SIGHUP','SIGQUIT']) {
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
  if (!streaming && size >= 5200) {
    try {
      const bytes = Buffer.concat(chunks.map(([,b]) => b))
      const stderr = chunks.filter(([out]) => out === process.stderr).slice(-2).map(([,b])=>b.toString()).join('').slice(-700)
      result = archive(home, id, bytes, { code, stderr })
    } catch { /* Full output is the fallback, never run the command twice. */ }
  }
  if (result) process.stdout.write(result.sample)
  else flush()
  process.exitCode = code
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run(process.argv[2], process.argv[3], process.argv[4])
}
