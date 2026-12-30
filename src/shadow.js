import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { aclError, checkAcl, tighten } from './windows-acl.js'

export const CAP = 256 * 1024 ** 2
export const digest = data => createHash('sha256').update(data).digest('hex')
export const realPath = p => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p))
export function normalizeComparablePath(p, platform = process.platform) {
  let s = String(p)
  if (platform === 'win32') {
    if (/^\\\\\?\\UNC\\/i.test(s)) s = '\\\\' + s.slice(8)
    else if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(s)) s = s.slice(4)
    s = s.replaceAll('/', '\\')
    s = /^[A-Za-z]:\\+$/.test(s) ? s.slice(0, 3) : s.replace(/\\+$/, '')
    return s.toLowerCase()
  }
  return s.length > 1 ? s.replace(/\/+$/, '') : s
}
export function isWithinDir(filePath, dirPath, platform = process.platform) {
  const f = normalizeComparablePath(filePath, platform)
  const d = normalizeComparablePath(dirPath, platform)
  if (!f || !d || f.includes('\0') || d.includes('\0')) return false
  const s = platform === 'win32' ? '\\' : '/'
  const prefix = d.endsWith(s) ? d : d + s
  if (!f.startsWith(prefix)) return false
  const rel = f.slice(prefix.length)
  return Boolean(rel) && !rel.split(s).some(part => part === '' || part === '.' || part === '..')
}
export function samePath(a, b, platform = process.platform) {
  return normalizeComparablePath(a, platform) === normalizeComparablePath(b, platform)
}
const win = process.platform === 'win32'
const pairName = /^(ingress|compact|fold)-([0-9a-f]{32})\.(txt|json)$/
const valid = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s) &&
  !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)
export function session(s) {
  if (!valid(s)) throw Error('Invalid session')
  return s
}
// The owner and DACL can change without changing the file ID. Share checks
// only within one synchronous operation, including its nested vault calls.
// Standalone directory probes always verify the current security descriptor.
let acl
export function withAclChecks(operation) {
  if (!win || acl) return operation()
  acl = new Map()
  try { return operation() } finally { acl = undefined }
}
function directoryStat(path) {
  try {
    const st = fs.lstatSync(path,{bigint:true,throwIfNoEntry:false})
    if (st && (!st.isDirectory() || st.isSymbolicLink())) throw Error('Unsafe directory')
    return st
  } catch (err) {
    if (win) throw aclError()
    throw err
  }
}
function inspectDirectory(path,st,created,write) {
  if (!win) {
    if (write) fs.chmodSync(path,0o700)
    return st
  }
  const cached = acl?.get(path)
  if (!created && st.ino && cached && sameFile(st,cached)) return st
  const {inheritsFiles} = checkAcl(path,{created,write})
  const after = directoryStat(path)
  if (!after || !sameFile(st,after)) throw aclError()
  if (st.ino && acl && acl.size<256) acl.set(path,{dev:st.dev,ino:st.ino,inheritsFiles})
  return st
}
export function peekDirectory(path) {
  const st = directoryStat(path)
  return st && inspectDirectory(path,st,false,false)
}
export function directory(path) {
  let st = directoryStat(path), created = false
  if (!st) {
    try { fs.mkdirSync(path,{mode:0o700}); created = true }
    catch (e) { if (e.code!=='EEXIST') throw win ? aclError() : e }
    st = directoryStat(path)
    if (!st) throw win ? aclError() : Error('Unsafe directory')
  }
  inspectDirectory(path,st,created,true)
  return path
}
export function sameFile(a,b) {
  return a.dev === b.dev && a.ino === b.ino
}
export function isRegular(st) {
  return st?.isFile() && !st.isSymbolicLink() && (st.nlink === 1 || st.nlink === 1n)
}
export function regular(path,options) {
  const st = fs.lstatSync(path,options)
  if (!isRegular(st)) throw Error('Unsafe file')
  return st
}
export function readHeader(fd,size,max) {
  const limit = Math.min(size,max)
  const parts = []
  // Read only the header blocks, even when the telemetry tail starts much later.
  for (let offset=0; offset<limit;) {
    const buffer = Buffer.alloc(Math.min(16384,limit-offset))
    const n = fs.readSync(fd,buffer,0,buffer.length,offset)
    if (!n) throw Error('File changed')
    const bytes = buffer.subarray(0,n)
    const newline = bytes.indexOf(10)
    if (newline>=0) {
      const last = bytes.subarray(0,newline)
      return parts.length ? Buffer.concat([...parts,last]) : last
    }
    parts.push(bytes)
    offset += n
  }
  if (size>limit) throw Error('Oversized header')
  return Buffer.concat(parts)
}
// Keep the descriptor open through all caller-specific checks and the read.
export function withVerifiedFile(path,expected,read) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const opened = fs.fstatSync(fd,{bigint:true})
    if (!isRegular(opened) || !sameFile(opened,expected)) throw Error('File changed')
    return read(fd,opened)
  } finally { fs.closeSync(fd) }
}
export function readOpenedFile(fd,size,max=CAP,headerOnly=false) {
  if (headerOnly) return readHeader(fd,size,max)
  if (size>max) throw Error('Over budget')
  return fs.readFileSync(fd)
}
export function readFile(path, max = CAP, headerOnly = false) {
  const st = regular(path,{bigint:true})
  if (!headerOnly && st.size > max) throw Error('Over budget')
  return withVerifiedFile(path,st,(fd,opened)=>readOpenedFile(fd,Number(opened.size),max,headerOnly))
}
export function atomic(file,data,{diagnostic=false}={}) {
  const tmp = file+'.'+randomUUID()+'.tmp'
  const parent = dirname(file)
  try {
    const fd = fs.openSync(tmp,'wx',0o600)
    try {
      // The owner may protect the directory without enabling inheritance.
      // Secure that new file before writing content. Never reset the parent.
      if (win && !diagnostic) {
        const cached = acl?.get(parent)
        if (cached?.inheritsFiles) {
          const st = directoryStat(parent)
          if (!st || !sameFile(cached,st)) throw aclError()
        } else tighten(tmp,false)
      } else if (!win) fs.fchmodSync(fd,0o600)
      fs.writeFileSync(fd,data)
    } finally { fs.closeSync(fd) }
    fs.renameSync(tmp,file)
  } finally { fs.rmSync(tmp,{force:true}) }
}
const delay = new Int32Array(new SharedArrayBuffer(4))
const STALE_EMPTY_LOCK_MS = 60_000
// Under an exclusive claim, recheck the dead owner's nonce or the empty file
// left by a crash between exclusive creation and writing the nonce.
function recover(lock) {
  let owner, st
  try {
    owner = readFile(lock,128).toString()
    if (owner.length === 0) {
      st = regular(lock)
      if (st.size !== 0 || Date.now() - st.mtimeMs <= STALE_EMPTY_LOCK_MS) return
    }
  } catch { return }
  if (owner) {
    if (!/^[1-9]\d*:[a-f0-9-]{36}$/.test(owner)) return
    try { process.kill(Number(owner.split(':')[0]),0); return }
    catch (e) { if (e.code !== 'ESRCH') return }
  }
  const claim = lock+'.reap'
  try { fs.writeFileSync(claim,'',{flag:'wx',mode:0o600}) }
  catch (e) {
    if (e.code !== 'EEXIST') return
    try {
      if (Date.now() - regular(claim).mtimeMs > STALE_EMPTY_LOCK_MS) fs.unlinkSync(claim)
    } catch { /* another contender recovered it */ }
    return
  }
  try {
    if (st) {
      const current = regular(lock)
      if (!sameFile(st,current) || current.size !== 0 || current.mtimeMs !== st.mtimeMs) return
    } else if (readFile(lock,128).toString() !== owner) return
    fs.unlinkSync(lock)
  } catch { /* another contender recovered it */ }
  finally { fs.unlinkSync(claim) }
}
export function locked(base, fn) {
  const lock = join(base, '.lock')
  const until = Date.now() + 5000
  for (;;) {
    try { fs.writeFileSync(lock, process.pid+":"+randomUUID(), { mode: 0o600, flag: 'wx' }); break }
    catch (e) {
      if (e.code !== 'EEXIST' || Date.now() > until) throw Error('Vault busy or inaccessible')
      recover(lock)
      Atomics.wait(delay, 0, 0, 15)
    }
  }
  try { return fn() } finally { fs.unlinkSync(lock) }
}
export function root(home) {
  return directory(join(resolve(home), 'live-compact'))
}
// Recorded hook reviews must not create directories, change ACLs or acquire
// the writer lock. State files are published by atomic rename.
export function peekState(home,id) {
  const base = join(resolve(home),'live-compact')
  const dir = join(base,'state')
  const file = join(dir,session(id)+'.json')
  try {
    if (!peekDirectory(base) || !peekDirectory(dir)) return {}
    return JSON.parse(readFile(file,1024**2))
  } catch (e) {
    if (e.code==='ENOENT') return {}
    throw e
  }
}
export const reviewState = peekState
export function state(home, id, change) {
  return withAclChecks(()=>sessionState(home,id,change))
}
function sessionState(home,id,change) {
  const base = directory(join(root(home), 'state'))
  const file = join(base, session(id) + '.json')
  return locked(base, () => {
    const before = fs.existsSync(file) ? readFile(file, 1024 ** 2).toString() : undefined
    const s = before===undefined ? {} : JSON.parse(before)
    if (change) {
      change(s)
      const json = JSON.stringify(s)
      if (Buffer.byteLength(json)>1024**2) throw Error('Session metadata budget exceeded')
      if (json!==before) atomic(file,json)
    }
    return s
  })
}
export const targetId = kind => kind + ':' + randomUUID().replaceAll('-', '')
function filename(dir, target) {
  if (typeof target !== 'string' || !/^(ingress|compact|fold):[a-f0-9]{32}$/.test(target)) throw Error('Invalid target')
  return join(dir, target.replace(':', '-'))
}
function inventory(base,{cleanup=false,only}={}) {
  const pairs = new Map()
  let bytes = 0
  for (const name of only ? [only] : fs.readdirSync(base)) {
    if (name === '.lock' || name === '.lock.reap') continue
    const dir = join(base, session(name))
    if (!peekDirectory(dir)) continue
    for (const item of fs.readdirSync(dir)) {
      const path = join(dir, item)
      if (/^(?:ingress|compact|fold)-[a-f0-9]{32}\.(?:txt|json)\.[a-f0-9-]{36}\.tmp$/.test(item)) {
        if (cleanup) { regular(path); fs.unlinkSync(path) }
        continue
      }
      let st
      try { st = regular(path) }
      catch (e) { if (!cleanup && e.code==='ENOENT') continue; throw e }
      bytes += st.size
      const m = item.match(pairName)
      if (!m) continue
      const key = path.slice(0, path.lastIndexOf('.'))
      let pair = pairs.get(key) || { id: name, target: m[1] + ':' + m[2], size: 0, used: 0 }
      pair[m[3]] = path
      pair.size += st.size
      if (m[3] === 'json') pair.used = st.mtimeMs
      pairs.set(key, pair)
    }
  }
  return { pairs: [...pairs.values()].sort((a,b) => a.used - b.used), bytes }
}
export function vault(home, id, cap = CAP) {
  const base = directory(join(root(home), 'shadow'))
  const dir = directory(join(base, session(id)))
  if (!Number.isSafeInteger(cap) || cap <= 0 || cap > CAP) throw Error('Invalid budget')
  // A vault handle may outlive the operation that opened it.
  function access(fn) {
    return withAclChecks(()=>{
      if (win && (!peekDirectory(dirname(base)) || !peekDirectory(base) || !peekDirectory(dir))) throw aclError()
      return locked(base,fn)
    })
  }
  function put(target, data, info = {}) {
    const f = filename(dir, target)
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const meta = { ...info, id, target, bytes: body.length, sha256: digest(body), created: Date.now() }
    const json = JSON.stringify(meta)
    const size = body.length + Buffer.byteLength(json)
    if (size > cap) throw Error('Over budget')
    return access(() => {
      if (fs.existsSync(f + '.json') || fs.existsSync(f + '.txt')) throw Error('Duplicate target')
      const { pairs, bytes } = inventory(base,{cleanup:true})
      let needed = bytes + size - cap
      const victims = []
      for (const pair of pairs) {
        if (needed <= 0) break
        victims.push(pair)
        needed -= pair.size
      }
      if (needed > 0) throw Error('Insufficient reclaimable space')
      // Hold the reservation through publication. Metadata commits the pair.
      for (const p of victims) {
        if (p.json) fs.unlinkSync(p.json)
        if (p.txt) fs.unlinkSync(p.txt)
      }
      atomic(f + '.txt', body)
      try { atomic(f + '.json', json) }
      catch (e) { fs.unlinkSync(f + '.txt'); throw e }
      return meta
    })
  }
  function get(target, touch = true) {
    const f = filename(dir, target)
    return access(() => {
      if (!fs.lstatSync(dir).isDirectory()) throw Error('Unsafe directory')
      const meta = JSON.parse(readFile(f + '.json'))
      const body = readFile(f + '.txt')
      if (meta.id !== id || meta.target !== target || meta.bytes !== body.length ||
          meta.sha256 !== digest(body)) throw Error('Integrity failure')
      if (touch) fs.utimesSync(f + '.json', new Date(), new Date())
      return { meta, body }
    })
  }
  function list() {
    return access(() => {
      if (!fs.lstatSync(dir).isDirectory()) throw Error('Unsafe directory')
      return fs.readdirSync(dir).filter(s => pairName.test(s) && s.endsWith('.json'))
        .map(s => JSON.parse(readFile(join(dir, s))))
        .filter(m => !m.transient && m.id === id && filename(dir, m.target))
        .sort((a,b) => b.created - a.created)
    })
  }
  function discardSnapshot(target) {
    const f = filename(dir,target)
    access(()=>{
      if (!fs.existsSync(f+'.json')) return
      const meta = JSON.parse(readFile(f+'.json'))
      if (!meta.transient || meta.id!==id || meta.target!==target) throw Error('Invalid snapshot')
      fs.unlinkSync(f+'.json')
      fs.rmSync(f+'.txt',{force:true})
    })
  }
  function has(target) {
    const f = filename(dir,target)
    return access(()=>fs.existsSync(f+'.json') && fs.existsSync(f+'.txt'))
  }
  return { put, get, list, dir, discardSnapshot, has }
}
// Never expose filesystem error text, malformed JSON excerpts or untrusted
// event names, including in diagnostics retained by older installations.
const hookEvents = new Set(['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','PostModelRequest','PreCompact','PostCompact'])
const hookErrors = new Set(['Foreign rollout','Session mismatch','Invalid session','Unsafe directory','Unsafe file',
  'Over budget','File changed','Oversized header','Vault busy or inaccessible','Session metadata budget exceeded',
  'Windows SID unavailable','Insufficient reclaimable space','Integrity failure','Duplicate target'])
export function hookError(event,message,at=Date.now()) {
  return {event:hookEvents.has(event) ? event : 'unknown',
    message:hookErrors.has(message) ? message : 'Hook processing failed',at:Number.isSafeInteger(at) ? at : null}
}
function sessionStats(id,s,pairs) {
  const net = (s.raw || 0) - (s.inline || 0)
  return { session: id, disabled:!!s.disabled, retained: pairs.filter(p => p.id === id && p.json && p.txt).length,
    archivedOutputs: s.archived || 0, rawBytes: s.raw || 0, inlineBytes: s.inline || 0,
    savedBytes: net, estimatedTokensSaved: Math.floor(net / 4), compactions: s.compactions || 0,
    checkpoints: s.folds || 0, recallHits: s.hits || 0, notices: s.notices || 0,
    ...(s.lastPreToolUse ? { lastPreToolUse:s.beforeStats ?? s.lastPreToolUse } : {}),
    ...(s.lastHookError ? { lastHookError:hookError(s.lastHookError.event,s.lastHookError.message,s.lastHookError.at) } : {}) }
}
export function peekStats(home,id,snapshot) {
  const root = join(resolve(home),'live-compact')
  const base = join(root,'shadow')
  const pairs = peekDirectory(root) && peekDirectory(base)
    ? inventory(base,{only:session(id)}).pairs : []
  return sessionStats(id,snapshot,pairs)
}
export function stats(home, only) {
  return withAclChecks(()=>collectStats(home,only))
}
function collectStats(home,only) {
  if (only !== undefined) session(only)
  const root = join(resolve(home),'live-compact')
  const base = join(root,'shadow'), states = join(root,'state')
  const exists = peekDirectory(root)
  const { pairs, bytes } = exists && peekDirectory(base) ? inventory(base) : {pairs:[],bytes:0}
  const names = !only && exists && peekDirectory(states) ? fs.readdirSync(states) : []
  const ids = only ? [only] : [...new Set([...pairs.map(p => p.id),
    ...names.filter(n => n.endsWith('.json')).map(n => n.slice(0,-5))])]
  const sessions = ids.map(id=>sessionStats(id,peekState(home,id),pairs))
  return { budget: CAP, vaultBytes: bytes, sessions }
}
