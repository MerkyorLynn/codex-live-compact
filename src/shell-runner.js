import { lstatSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { observe, sanitizedError } from './diagnostics.js'
import { archive } from './ingress.js'
import { realPath, samePath, session, CAP, state, reviewState } from './shadow.js'

import { safeReadOrTest, targetedRead, windowsReadPath } from './commands.js'
import { ingressPolicy } from './session-policy.js'
export { safeReadOrTest, targetedRead }

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
function catSize(cwd, args, win) {
  let bytes = 0, flags = true
  for (const file of args) {
    if (file === '-') return
    if (flags && file === '--') { flags = false; continue }
    if (flags && file.startsWith('-')) continue
    try {
      const path = resolve(cwd,win ? file.replaceAll('\\','/') : file)
      // Do not follow a junction into a share during the hook's size probe.
      if (win && process.platform==='win32') {
        let dir = parse(path).root
        if (!/^[a-z]:\\$/i.test(dir)) return
        for (const part of path.slice(dir.length).split(sep).slice(0,-1)) {
          dir = join(dir,part)
          if (lstatSync(dir).isSymbolicLink()) return
        }
      }
      const st = lstatSync(path)
      if (!st.isFile()) return
      bytes += st.size
    } catch { return }
  }
  return bytes
}

function foreground(cmd, eligible) {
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
    if (args.includes('-') || !eligible(args)) return false
  }
  return true
}

const rawTools = new Set(['exec_command','tools.exec_command','shell_command'])

export function evaluateRewrite(home,x,s,win=process.platform==='win32') {
  if (x.tool_target_is_remote===true) return {reason:'not-eligible-for-rewrite'}
  if (s.disabled) return {reason:'disabled'}
  if (s.frozen) return {reason:'frozen'}
  const raw = rawTools.has(x.tool_name)
  if (!raw && x.tool_name!=='Bash') return {reason:'unsupported-tool'}
  const input = x.tool_input
  const field = raw && input && Object.hasOwn(input,'cmd') ? 'cmd' : 'command'
  const cmd = input?.[field]
  if (typeof cmd!=='string' || !cmd.trim() || cmd.includes('\0') ||
      (Object.hasOwn(input,'cmd') && Object.hasOwn(input,'command'))) return {reason:'invalid-command'}
  if (input.tty || input.run_in_background || input.background) return {reason:'tty-or-background'}
  if (/(?:codex-live-compact|live-compact[\\/]|shell-runner\.js|\/dev\/tty)/i.test(cmd)) return {reason:'self-command'}
  // EncodedCommand expands UTF-16 input past Windows' process command limit.
  if (cmd.length>24000 || (win && Buffer.byteLength(cmd,'utf16le')>23000)) return {reason:'too-long'}
  const bypass = x.permission_mode==='bypassPermissions'
  let reason = 'not-eligible-for-rewrite'
  if (input.shell || input.env || input.prefix_rule || input.additional_permissions ||
      (input.sandbox_permissions && input.sandbox_permissions!=='use_default')) return {reason}
  let cwd = x.cwd ?? process.cwd()
  let workdir = input.workdir ?? ''
  if (typeof cwd!=='string' || !cwd || typeof workdir!=='string') return {reason}
  if (win) {
    // Accept Codex's verbatim local drive cwd, never a UNC/device namespace.
    const verbatimDrive = /^\\\\\?\\(?=[a-z]:[\\/])/i
    cwd = cwd.replace(verbatimDrive,'')
    workdir = workdir.replace(verbatimDrive,'')
    if (/^[\\/]{2}/.test(cwd) || /^[\\/]{2}/.test(workdir)) return {reason}
  }
  cwd = resolve(cwd,workdir)
  const minBytes = 4 * ingressPolicy({...s},false,{pureRead:targetedRead(cmd)}).threshold
  const eligible = args => {
    const size = catSize(cwd,args,win)
    if (size===undefined) return bypass
    if (size<=minBytes) { reason = 'small-file'; return false }
    return bypass || size<=CAP
  }
  // PowerShell backslashes are literal path separators, not POSIX escapes.
  const literal = win && bypass && windowsReadPath(cmd)
  const approval = bypass
    ? literal ? eligible([literal]) : foreground(cmd.trim(),eligible)
    : safeReadOrTest(cmd,eligible,win)
  if (!approval) return {reason}
  const runner = fileURLToPath(new URL('shell-runner.js', import.meta.url))
  const argv = [process.execPath,runner,home,session(x.session_id)]
  const command = win
    ? '& '+[...argv,Buffer.from(cmd).toString('base64')].map(a=>"'"+a.replaceAll("'","''")+"'").join(' ')
    : [...argv,cmd].map(quote).join(' ')
  const updatedInput = raw ? {...input,[field]:command} : {command}
  return {reason:'rewritten',change:{permissionDecision:'allow',updatedInput}}
}

export function rewrite(home,x,s,win=process.platform==='win32') {
  s ??= x.review_only===true ? reviewState(home,x.session_id) : state(home,x.session_id)
  return evaluateRewrite(home,x,s,win).change
}

export function shellCommand(cmd,win=process.platform==='win32') {
  if (!win) return [isAbsolute(process.env.SHELL || '') ? process.env.SHELL : '/bin/sh',['-c',cmd]]
  // Windows PowerShell defaults to ANSI on BOM-less files. Match pwsh for
  // literal reads without overriding the encoding of arbitrary user scripts.
  const script = "$ProgressPreference = 'SilentlyContinue'\n"+
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n"+
    (windowsReadPath(cmd) ? "$PSDefaultParameterValues['Get-Content:Encoding'] = 'UTF8'\n" : '')+
    cmd+"\n$success = $?\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (!$success) { exit 1 }"
  return ['powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')]]
}

function milliseconds(value,fallback) {
  return /^\d+$/.test(value) && Number(value)<=2147483647 ? Number(value) : fallback
}

const drainTimeout = 5000
// One queue per descriptor. Pause the corresponding child pipe as soon as
// write() returns false, even when replaying a previously buffered prefix.
function output(pipe,out) {
  let queue = [], head = 0, blocked = false, closed = false, finish, stallTimer, stalled = false
  function write(buf) {
    if (closed) return
    if (blocked) { queue.push(buf); return }
    if (!out.write(buf)) {
      blocked = true
      pipe.pause()
      out.once('drain',resume)
      // A full pipe can prevent the child from reaching exit at all.
      stallTimer = setTimeout(()=>{ stalled = true; stop() },drainTimeout)
    }
  }
  function resume() {
    clearTimeout(stallTimer)
    blocked = false
    while (!blocked && head<queue.length) write(queue[head++])
    if (blocked) return
    queue = []
    head = 0
    if (finish) out.write('',finish)
    else pipe.resume()
  }
  function stop() {
    clearTimeout(stallTimer)
    closed = true
    out.off('drain',resume)
    queue = []
    pipe.resume()
    finish?.()
  }
  out.once('error',stop)
  return {
    write,
    // A final write callback is a barrier even below the high water mark.
    drain:()=>new Promise(resolve=>{
      finish = resolve
      if (closed || out.destroyed) resolve()
      else if (!blocked) out.write('',resolve)
    }),
    dispose(timeout) {
      clearTimeout(stallTimer)
      if (timeout) stop()
      out.off('error',stop)
      return stalled
    }
  }
}

async function drainOutputs(outputs) {
  let timer, timedOut = false
  try {
    await Promise.race([
      Promise.all(outputs.map(o=>o.drain())),
      new Promise(resolve=>{ timer=setTimeout(()=>{ timedOut=true; resolve() },drainTimeout) })
    ])
  } finally {
    clearTimeout(timer)
    const stalled = outputs.map(out=>out.dispose(timedOut))
    timedOut ||= stalled.some(Boolean)
  }
  return timedOut
}

// A descendant may outlive the foreground shell. Read only the bytes already
// available at the deadline. read() also delivers them to the data handler.
function drainThrough(pipes) {
  let remaining = 256*1024
  for (const pipe of pipes) {
    pipe.pause()
    while (remaining && pipe.readableLength) {
      const part = pipe.read(Math.min(remaining,pipe.readableLength))
      if (!part) break
      remaining -= part.length
    }
  }
}

export async function run(home, id, cmd) {
  session(id)
  const win = process.platform==='win32'
  const [shell,args] = shellCommand(cmd)
  const executable = win
    ? join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0',shell) : shell
  const stdin = process.env.CODEX_LIVE_COMPACT_STDIN_IGNORE==='1' ? 'ignore' : 'inherit'
  const grace = milliseconds(process.env.CODEX_LIVE_COMPACT_CLOSE_GRACE_MS,600)
  const streamAfter = milliseconds(process.env.CODEX_LIVE_COMPACT_STREAM_AFTER_MS)
  const forwards = new Map()
  let child, pendingSignal, closeTimer, streamTimer, signal, code, outputs, timedOut
  let chunks = [], size = 0, streaming = false, cancelled = false
  function flush() {
    streaming = true
    for (const [out,buf] of chunks) out.write(buf)
    chunks = []
  }
  function cancel(sig) {
    cancelled = true
    flush()
    if (!child) pendingSignal ??= sig
    else child.kill(sig)
  }
  for (const sig of win ? ['SIGINT','SIGTERM'] : ['SIGINT','SIGTERM','SIGHUP','SIGQUIT']) {
    const fn = () => cancel(sig)
    forwards.set(sig,fn)
    process.on(sig,fn)
  }
  try {
    observe(home,id,{started:true})
    child = spawn(executable,args,{stdio:[stdin,'pipe','pipe'],windowsHide:true})
    const pipes = [child.stdout,child.stderr]
    outputs = [output(child.stdout,process.stdout),output(child.stderr,process.stderr)]
    for (const [i,pipe] of pipes.entries()) {
      const out = outputs[i]
      pipe.on('data',buf=>{
        size += buf.length
        if (size>CAP && !streaming) flush()
        if (streaming) out.write(buf)
        else chunks.push([out,buf])
      })
    }
    if (streamAfter!==undefined) streamTimer = setTimeout(flush,streamAfter)
    const done = new Promise((resolve,reject)=>{
      child.once('error',reject)
      child.once('close',resolve)
      child.once('exit',(status,sig)=>{
        code = status
        signal = sig
        if (signal) flush()
        closeTimer = setTimeout(()=>{
          drainThrough(pipes)
          resolve()
        },grace)
      })
    })
    if (pendingSignal) child.kill(pendingSignal)
    await done
    clearTimeout(closeTimer)
    clearTimeout(streamTimer)
    let result
    if (!cancelled && !signal && !streaming && size) {
      try {
        const bytes = Buffer.concat(chunks.map(([,b])=>b))
        const stderr = chunks.filter(([out])=>out===outputs[1]).slice(-2).map(([,b])=>b.toString()).join('')
        result = archive(home,id,bytes,{code,stderr,pureRead:targetedRead(cmd)})
        if (result) observe(home,id,{committed:true})
      } catch (err) {
        observe(home,id,{error:sanitizedError(err,'archive')})
      }
    }
    if (result) {
      chunks = []
      outputs[0].write(result.sample)
    } else flush()
    for (const pipe of pipes) {
      pipe.unref?.()
      pipe.destroy()
    }
    timedOut = await drainOutputs(outputs)
    if (timedOut) observe(home,id,{error:sanitizedError({code:'ETIMEDOUT'},'runner')})
  } catch (err) {
    for (const out of outputs || []) out.dispose(false)
    observe(home,id,{error:sanitizedError(err,'runner')})
    throw err
  } finally {
    clearTimeout(closeTimer)
    clearTimeout(streamTimer)
    for (const [sig,fn] of forwards) process.off(sig,fn)
  }
  if (signal) { process.kill(process.pid,signal); return }
  process.exitCode = code
  return timedOut
}
if (process.argv[1] && samePath(realPath(process.argv[1]), realPath(fileURLToPath(import.meta.url)))) {
  try {
    const timedOut = await run(process.argv[2],process.argv[3],process.platform==='win32' ? Buffer.from(process.argv[4],'base64').toString() : process.argv[4])
    // unref() alone cannot release an outstanding OS write request.
    if (timedOut) process.exit(process.exitCode)
  } catch (err) {
    console.error('Shell runner failed',sanitizedError(err,'runner').code)
    process.exitCode = 1
  }
}
