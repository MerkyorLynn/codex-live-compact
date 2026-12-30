import { join } from 'node:path'
import { atomic, digest, readFile } from './shadow.js'

export const version = '0.3.0'
export const events = ['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','PostModelRequest','PreCompact','PostCompact']
const codes = new Set(['ESHADOWACL','EACCES','EPERM','EIO','ENOENT','ENOSPC','EBUSY','EROFS','ETIMEDOUT',
  'EPIPE','ESUBPROCESS','EINVAL','EUNKNOWN'])
const stages = new Set(['hook','runner','archive','mcp','doctor','cli'])
export function sanitizedError(err,stage) {
  const code = codes.has(err?.code) ? err.code : Number.isInteger(err?.status) ? 'ESUBPROCESS'
    : err instanceof SyntaxError || err instanceof TypeError ? 'EINVAL' : 'EUNKNOWN'
  const category = code==='ESHADOWACL' ? 'acl' : code==='ESUBPROCESS' ? 'subprocess'
    : code==='EINVAL' ? 'input' : code==='EUNKNOWN' ? 'runtime' : 'io'
  return {category,stage:stages.has(stage) ? stage : 'unknown',code}
}

// Independent of the vault and its locks. Only fixed vocabulary, booleans
// and a timestamp survive either serialization or readback. No session IDs.
export const diagnosticPath = home => join(home,'.live-compact-diagnostics.json')
function clean(row) {
  return {
    pluginVersion:version,
    lastObservedEvent:events.includes(row?.lastObservedEvent) ? row.lastObservedEvent : null,
    lastObservedAt:Number.isSafeInteger(row?.lastObservedAt) ? row.lastObservedAt : null,
    rewriteReturned:row?.rewriteReturned===true,
    runnerStarted:row?.runnerStarted===true,
    archiveCommitted:row?.archiveCommitted===true,
    lastSanitizedError:row?.lastSanitizedError ? sanitizedError(row.lastSanitizedError,row.lastSanitizedError.stage) : null
  }
}
function records(home) {
  try {
    return JSON.parse(readFile(diagnosticPath(home),65536)).filter(r=>r?.pluginVersion===version &&
      typeof r.key==='string' && /^[a-f0-9]{64}$/.test(r.key)).slice(0,64)
      .map(r=>({key:r.key,...clean(r)}))
  } catch { return [] }
}
export function lifecycle(home,id) {
  const rows = records(home)
  const key = id && digest(id)
  if (key) return clean(rows.find(r=>r.key===key))
  return clean(rows.reduce((latest,r)=>r.lastObservedAt>latest?.lastObservedAt ? r : latest,rows[0]))
}
export function observe(home,id,{event,rewrite,started,committed,error}={}) {
  try {
    const key = digest(id)
    const rows = records(home)
    const row = clean(rows.find(r=>r.key===key))
    if (events.includes(event)) {
      row.lastObservedEvent = event
      row.lastObservedAt = Date.now()
    }
    if (rewrite!==undefined) {
      row.rewriteReturned = rewrite
      row.runnerStarted = row.archiveCommitted = false
    }
    if (started) {
      row.runnerStarted = true
      row.archiveCommitted = false
    }
    if (committed) row.archiveCommitted = true
    if (error) row.lastSanitizedError = error
    const next = [{key,...clean(row)},...rows.filter(r=>r.key!==key).slice(0,63)]
    // This content-free fallback must work even when WRITE_DAC is denied.
    atomic(diagnosticPath(home),JSON.stringify(next),{diagnostic:true})
  } catch { /* Diagnostics must never change hook or command behavior. */ }
}
