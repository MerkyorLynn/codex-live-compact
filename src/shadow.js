import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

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
const acl = new Map()
let sid
function secure(path, directory) {
  if (!win) return fs.chmodSync(path, directory ? 0o700 : 0o600)
  const stat = directory && fs.lstatSync(path,{bigint:true})
  const identity = stat && stat.dev+':'+stat.ino
  if (directory && stat.ino && acl.get(path)===identity) return
  sid ??= execFileSync(join(process.env.SystemRoot || 'C:\\Windows','System32','whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).match(/S-1-[0-9-]+/i)?.[0]
  if (!sid) throw Error('Windows SID unavailable')
  execFileSync(join(process.env.SystemRoot || 'C:\\Windows','System32','icacls.exe'), [path, '/inheritance:r', '/grant:r',
    '*' + sid + ':' + (directory ? '(OI)(CI)' : '') + 'F'], { stdio: 'pipe' })
  if (directory) {
    if (acl.size >= 256) acl.delete(acl.keys().next().value)
    acl.set(path,identity)
  }
}
export function directory(path) {
  try { fs.mkdirSync(path, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  const s = fs.lstatSync(path)
  if (!s.isDirectory() || s.isSymbolicLink()) throw Error('Unsafe directory')
  secure(path, true)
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
export function atomic(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
    secure(tmp, false)
    fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}
const delay = new Int32Array(new SharedArrayBuffer(4))
// Only reap the same dead owner's nonce, under a separate exclusive claim.
// A delayed contender cannot unlink the next writer's lock.
function recover(lock) {
  let owner
  try { owner = readFile(lock,128).toString() } catch { return }
  if (!/^[1-9]\d*:[a-f0-9-]{36}$/.test(owner)) return
  try { process.kill(Number(owner.split(':')[0]),0); return }
  catch (e) { if (e.code !== 'ESRCH') return }
  const claim = lock+'.reap'
  try { fs.writeFileSync(claim,'',{flag:'wx',mode:0o600}) } catch { return }
  try {
    if (readFile(lock,128).toString() === owner) fs.unlinkSync(lock)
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
export function reviewState(home,id) {
  const base = join(resolve(home),'live-compact')
  const dir = join(base,'state')
  const file = join(dir,session(id)+'.json')
  try {
    for (const path of [base,dir]) {
      if (!fs.lstatSync(path).isDirectory()) throw Error('Unsafe directory')
    }
    return JSON.parse(readFile(file,1024**2))
  } catch (e) {
    if (e.code==='ENOENT') return {}
    throw e
  }
}
export function state(home, id, change) {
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
function inventory(base) {
  const pairs = new Map()
  let bytes = 0
  for (const name of fs.readdirSync(base)) {
    if (name === '.lock' || name === '.lock.reap') continue
    const dir = join(base, session(name))
    if (!fs.lstatSync(dir).isDirectory()) throw Error('Unsafe session directory')
    for (const item of fs.readdirSync(dir)) {
      const path = join(dir, item)
      const st = regular(path)
      if (/^(?:ingress|compact|fold)-[a-f0-9]{32}\.(?:txt|json)\.[a-f0-9-]{36}\.tmp$/.test(item)) {
        fs.unlinkSync(path)
        continue
      }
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
  function put(target, data, info = {}) {
    const f = filename(dir, target)
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const meta = { ...info, id, target, bytes: body.length, sha256: digest(body), created: Date.now() }
    const json = JSON.stringify(meta)
    const size = body.length + Buffer.byteLength(json)
    if (size > cap) throw Error('Over budget')
    return locked(base, () => {
      if (fs.existsSync(f + '.json') || fs.existsSync(f + '.txt')) throw Error('Duplicate target')
      const { pairs, bytes } = inventory(base)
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
    return locked(base, () => {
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
    return locked(base, () => {
      if (!fs.lstatSync(dir).isDirectory()) throw Error('Unsafe directory')
      return fs.readdirSync(dir).filter(s => pairName.test(s) && s.endsWith('.json'))
        .map(s => JSON.parse(readFile(join(dir, s))))
        .filter(m => !m.transient && m.id === id && filename(dir, m.target))
        .sort((a,b) => b.created - a.created)
    })
  }
  function discardSnapshot(target) {
    const f = filename(dir,target)
    locked(base,()=>{
      if (!fs.existsSync(f+'.json')) return
      const meta = JSON.parse(readFile(f+'.json'))
      if (!meta.transient || meta.id!==id || meta.target!==target) throw Error('Invalid snapshot')
      fs.unlinkSync(f+'.json')
      fs.rmSync(f+'.txt',{force:true})
    })
  }
  function has(target) {
    const f = filename(dir,target)
    return locked(base,()=>fs.existsSync(f+'.json') && fs.existsSync(f+'.txt'))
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
    message:hookErrors.has(message) ? message : 'Hook processing failed',at}
}
export function stats(home, only) {
  if (only !== undefined) session(only)
  const base = directory(join(root(home), 'shadow'))
  const { pairs, bytes } = locked(base, () => inventory(base))
  const ids = only ? [only] : [...new Set([...pairs.map(p => p.id),
    ...fs.readdirSync(directory(join(root(home), 'state'))).filter(n => n.endsWith('.json')).map(n => n.slice(0,-5))])]
  const sessions = ids.map(id => {
    const s = state(home, id)
    const net = (s.raw || 0) - (s.inline || 0)
    return { session: id, disabled:!!s.disabled, retained: pairs.filter(p => p.id === id && p.json && p.txt).length,
      archivedOutputs: s.archived || 0, rawBytes: s.raw || 0, inlineBytes: s.inline || 0,
      savedBytes: net, estimatedTokensSaved: Math.floor(net / 4), compactions: s.compactions || 0,
      checkpoints: s.folds || 0, recallHits: s.hits || 0, notices: s.notices || 0,
      ...(s.lastPreToolUse ? { lastPreToolUse:s.beforeStats ?? s.lastPreToolUse } : {}),
      ...(s.lastHookError ? { lastHookError:hookError(s.lastHookError.event,s.lastHookError.message,s.lastHookError.at) } : {}) }
  })
  return { budget: CAP, vaultBytes: bytes, sessions }
}
