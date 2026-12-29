import fs from 'node:fs'
import { join, dirname, relative, sep, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { atomic, directory, withAclChecks, peekDirectory, readFile, digest, locked } from './shadow.js'
import { diagnosticPath, lifecycle, sanitizedError } from './diagnostics.js'
import { bundle, paths, marketData, marketFile, json } from './bundle.js'
import { merge, strip } from './config.js'
import { context } from './context.js'

export function manageSession(home,id,command,value) {
  switch (command) {
    case 'disable':
    case 'enable': return context(home,id,{action:command})
    case 'freeze':
    case 'unfreeze': return context(home,id,{action:'freeze',freeze:command==='freeze'})
    case 'preset': return context(home,id,{action:command,preset:value})
    default: throw Error('Unknown session command')
  }
}

function ensurePath(home,dir) {
  let path = home
  for (const part of relative(home,dir).split(sep)) {
    if (!part || part === '..') throw Error('Invalid managed directory')
    path = join(path,part)
    if (!fs.existsSync(path)) directory(path)
    else if (!fs.lstatSync(path).isDirectory()) throw Error('Unsafe managed directory')
  }
}
const read = path => fs.existsSync(path) ? readFile(path).toString() : ''
function compare(path,value) {
  return fs.existsSync(path) && readFile(path).equals(value)
}
function filesFor(home,b) {
  const {market,plugin,cache} = paths(home)
  const files = new Map([[join(market,marketFile),marketData()]])
  for (const root of [plugin,cache]) for (const [key,data] of b.files) files.set(join(root,key),data)
  return files
}
function snapshot(home,files) {
  return Object.fromEntries([...files].map(([path,data])=>[relative(home,path),digest(data)]))
}
function checkTree(home,files,previous) {
  function checkChildren(dir) {
    if (!fs.existsSync(dir)) return
    if (!fs.lstatSync(dir).isDirectory()) throw Error('Unsafe plugin directory')
    for (const key of fs.readdirSync(dir)) {
      const path = join(dir,key)
      if (files.has(path)) continue
      if (![...files.keys()].some(file=>file.startsWith(path+sep))) throw Error('Unexpected plugin file. Refusing to trust altered bundle.')
      checkChildren(path)
    }
  }
  for (const [path,data] of files) {
    let d = dirname(path)
    while (d !== home) {
      if (fs.existsSync(d) && !fs.lstatSync(d).isDirectory()) throw Error('Unsafe parent directory')
      d = dirname(d)
    }
    if (fs.existsSync(path) && !compare(path,data) && previous?.[relative(home,path)] !== digest(readFile(path)))
      throw Error('Refusing to overwrite a modified or unowned plugin file')
  }
  const {plugin,cache} = paths(home)
  checkChildren(plugin)
  checkChildren(cache)
}
export function manage(dir,{remove=false,dryRun=false,purge=false}={}) {
  const home = resolve(dir)
  const {base,cache,market} = paths(home)
  const config = join(home,'config.toml'), receipt = join(base,'installed.json')
  const b = bundle(home), files = filesFor(home,b)
  function work() {
    const before = read(config)
    const after = remove ? strip(before) : merge(before,home,b)
    const previous = JSON.parse(read(receipt) || 'null')
    if (!remove || previous) checkTree(home,files,previous)
    const tracked = snapshot(home,files)
    const changed = before !== after || (remove ? !!previous ||
      (purge && [diagnosticPath(home),join(base,'state'),join(base,'shadow')].some(path=>fs.existsSync(path))) :
      !previous || [...files].some(([path,data])=>!compare(path,data)))
    const result = {home,changed,dryRun,action:remove?'uninstall':'install',cache,market}
    if (dryRun) return result
    if (before !== after && fs.existsSync(config)) {
      result.backup = config+'.live-compact-'+randomUUID()+'.bak'
      atomic(result.backup,before)
    }
    if (!remove) {
      for (const [path,data] of files) {
        ensurePath(home,dirname(path))
        if (!compare(path,data)) atomic(path,data)
      }
      directory(join(base,'shadow'))
      if (changed) atomic(receipt,json(tracked))
    }
    if (before !== after) {
      if (read(config) !== before) throw Error('Concurrent configuration edit detected')
      atomic(config,after)
    }
    if (remove) {
      if (previous) {
        for (const path of files.keys()) {
          if (previous[relative(home,path)] && fs.existsSync(path)) fs.unlinkSync(path)
          let d = dirname(path)
          while (d.startsWith(market+sep) || d === market || d.startsWith(cache+sep) || d === cache) {
            try { fs.rmdirSync(d) } catch { break }
            d = dirname(d)
          }
        }
        fs.unlinkSync(receipt)
      }
      if (purge && fs.existsSync(diagnosticPath(home))) fs.unlinkSync(diagnosticPath(home))
      if (purge) for (const key of ['shadow','state']) {
        const d = join(base,key)
        if (fs.existsSync(d) && fs.lstatSync(d).isDirectory()) fs.rmSync(d,{recursive:true})
      }
    }
    return result
  }
  if (dryRun) return work()
  fs.mkdirSync(home,{recursive:true,mode:0o700})
  return withAclChecks(()=>locked(directory(base),work))
}
const macBinaries = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex'
]
function codexVersion(home, {platform=process.platform, candidates=macBinaries} = {}) {
  const opts = {encoding:'utf8',timeout:5000,env:{...process.env,CODEX_HOME:home}}
  const probe = (bin, args=['--version']) => spawnSync(bin,args,opts)
  const explicit = process.env.CODEX_BIN
  const version = probe(explicit || (platform === 'win32' ? 'codex.exe' : 'codex'))
  if (explicit) return version
  if (platform === 'win32' && version.error?.code === 'ENOENT') {
    const cmdShim = probe(process.env.ComSpec || 'cmd.exe', ['/d','/s','/c','codex --version'])
    if (cmdShim.status === 0) return cmdShim
  }
  if (platform !== 'darwin' || version.error?.code !== 'ENOENT') return version
  for (const path of candidates) {
    try {
      if (!fs.statSync(path).isFile()) continue
      fs.accessSync(path,fs.constants.X_OK)
    } catch { continue }
    const app = probe(path)
    if (app.status === 0) return app
  }
  return version
}
export function doctor(dir, discovery) {
  const home = resolve(dir)
  const b = bundle(home)
  const version = codexVersion(home,discovery)
  const checks = { binary:version.status===0, authPresent:fs.existsSync(join(home,'auth.json')),
    config:false, bundle:false, mcp:false, privateShadow:false }
  const errors = {}
  try {
    const text = read(join(home,'config.toml'))
    checks.config = text === merge(text,home,b)
  } catch (err) { errors.config = sanitizedError(err,'doctor') }
  try {
    const files = filesFor(home,b)
    checkTree(home,files)
    checks.bundle = [...files].every(([path,data])=>compare(path,data))
  } catch (err) { errors.bundle = sanitizedError(err,'doctor') }
  try {
    const base = paths(home).base
    const st = peekDirectory(base) && peekDirectory(join(base,'shadow'))
    if (st) {
      const state = peekDirectory(join(base,'state'))
      checks.privateShadow = process.platform==='win32' ||
        [st,state].every(dir=>!dir || (dir.mode & 0o777n)===0o700n)
    }
  } catch (err) { errors.privateShadow = sanitizedError(err,'doctor') }
  if (checks.bundle) {
    try {
      const messages = [
        {id:0,method:'server/discover',params:{}},
        {id:1,method:'initialize',params:{protocolVersion:'2025-06-18',clientInfo:{name:'doctor',version:'1'},capabilities:{}}},
        {method:'notifications/initialized'},{id:2,method:'tools/list',params:{}}
      ]
      const input = messages.map(m=>JSON.stringify({jsonrpc:'2.0',...m})).join('\n')+'\n'
      const proc = spawnSync(b.server.command,b.server.args,{input,encoding:'utf8',timeout:5000,env:{...process.env,CODEX_HOME:home}})
      const replies = proc.stdout.trim().split('\n').map(l=>JSON.parse(l))
      checks.mcp = proc.status===0 && replies[0].id===0 && JSON.stringify(replies[0].result)==='{}' &&
        replies[1].result.serverInfo.name==='live_compact' &&
        replies[2].result.tools.some(t=>t.name==='live_compact_context')
    } catch (err) { errors.mcp = sanitizedError(err,'doctor') }
  }
  const diagnostics = lifecycle(home)
  const verified = ok => ok ? 'verified' : 'unverified'
  const host = {
    installed:verified(checks.bundle),
    mcpConnected:checks.bundle ? verified(checks.mcp) : 'unknown',
    hooksRegistered:checks.bundle ? verified(checks.config) : 'unknown',
    lastObservedDispatch:verified(diagnostics.lastObservedEvent && diagnostics.lastObservedAt)
  }
  const label = version.stdout?.trim()
  const safeVersion = /^(?:codex(?:-cli)? )?[a-z0-9.][a-z0-9.+_-]{0,80}$/i.test(label) &&
    !/^S-1-/i.test(label) ? label : undefined
  return {version:safeVersion,checks,host,lifecycle:diagnostics,...(Object.keys(errors).length?{errors}:{}),ok:Object.values(checks).every(Boolean)}
}
