import fs from 'node:fs'
import { readHeader, digest } from './shadow.js'
import { openVerifiedRollout, rolloutHeader } from './bridge.js'

const positive = v => Number.isSafeInteger(v) && v > 0
const count = v => positive(v) ? v : 0
const cached = u => u.cached_input_tokens ?? u.cached_tokens ??
  u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens
const reasoning = u => u.reasoning_output_tokens ?? u.reasoning_tokens ??
  u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens
export function normalizeUsage(u) {
  const input = u?.input_tokens ?? u?.prompt_tokens
  if (!positive(input)) return
  return {
    input_tokens:input,
    cached_input_tokens:count(cached(u)),
    output_tokens:count(u.output_tokens ?? u.completion_tokens),
    reasoning_output_tokens:count(reasoning(u))
  }
}
export function recordUsage(s,usage,model,window) {
  if (typeof model === 'string' && model.length <= 256 && model) s.model = model
  if (positive(window)) s.window = window
  if (!usage) return
  delete s.hookSample
  s.latest = usage.input_tokens
  s.usage = usage
  s.samples = (s.samples || 0)+1
}

// Verify the header and scan only the last 256 KiB for usage. Ignore split or partial rows.
export function readTelemetry(home,x) {
  const {start,readStart,tail} = openVerifiedRollout(home,x,(fd,size)=>{
    const start = Math.max(0,size-256*1024)
    // Include the preceding byte so a newline at index 0 preserves the entire first row.
    const readStart = Math.max(0,start-1)
    const buf = Buffer.alloc(size-readStart)
    const tail = buf.subarray(0,fs.readSync(fd,buf,0,buf.length,readStart))
    rolloutHeader(start ? readHeader(fd,size,1024**2) : tail,x.session_id)
    return {start,readStart,tail}
  },'rollout-')
  const result = {}
  let pos = start ? tail.indexOf(10)+1 : 0
  if (start && !pos) return result
  while (pos < tail.length) {
    const end = tail.indexOf(10,pos)
    const offset = readStart+pos
    const raw = tail.subarray(pos,end<0 ? tail.length : end)
    pos = end<0 ? tail.length : end+1
    let row
    try { row = JSON.parse(raw) } catch { continue }
    const p = row?.payload
    if (!p) continue
    if (row.type==='session_meta' && p.id!==x.session_id) throw Error('Session mismatch')
    if (['session_meta','turn_context'].includes(row.type) || p.type==='token_count') {
      const model = p.model ?? p.info?.model ?? p.model_id ?? p.collaboration_mode?.settings?.model
      if (typeof model==='string') result.model = model
      const window = p.info?.model_context_window ?? p.model_context_window
      if (positive(window)) result.window = window
    }
    if (p.type!=='token_count') continue
    const usage = normalizeUsage(p.info?.last_token_usage ?? p.last_token_usage ?? p.info ?? p)
    if (!usage) continue
    result.usage = usage
    // Codex can repeat the same cumulative counters on rate-limit updates.
    result.key = digest(JSON.stringify([p.info?.total_token_usage ?? offset,usage]))
  }
  return result
}
// Keep only bounded fingerprints in session state. A turn may have many
// requests, so a shared turn alone is never proof of a repeat.
function identity(value) {
  if ((typeof value==='string' && value) || Number.isSafeInteger(value)) return digest(JSON.stringify(value))
}
function sameRequest(a,b) {
  if (a.turn && b.turn && a.turn!==b.turn) return false
  const common = ['request','response'].filter(k=>a[k] && b[k])
  if (common.length) return common.every(k=>a[k]===b[k])
}
// Keep both ID aliases together in JSON session state, most recent last.
function rememberRequest(s,ids) {
  const recent = s.hookRequests ??= []
  const index = recent.findIndex(entry=>sameRequest(entry,ids))
  const entry = index<0 ? {} : recent.splice(index,1)[0]
  entry.turn ??= ids.turn
  entry.request ??= ids.request
  entry.response ??= ids.response
  recent.push(entry)
  if (recent.length>64) recent.shift()
  return index>=0
}
function repeated(s,x,direct,ids) {
  const last = s.hookSample, prior = s.usage
  if (!last || !prior || !s.latest) return false
  if (!last.rollout && !(last.post && ids.post)) return false
  const match = sameRequest(last,ids)
  if (match!==undefined) return match
  if (last.model && ids.model && last.model!==ids.model) return false

  // Compare raw optional fields before normalization turns omissions into
  // zeros. Fully specified anonymous direct requests may have equal counts.
  const cache = cached(x.token_usage), reason = reasoning(x.token_usage)
  return (last.rollout || cache==null || reason==null) &&
    prior.input_tokens===direct.input_tokens && prior.output_tokens===direct.output_tokens &&
    (cache==null || prior.cached_input_tokens===cache) &&
    (reason==null || prior.reasoning_output_tokens===reason)
}
export function hookUsage(home,x,s) {
  let t
  if (x.transcript_path) {
    try { t = readTelemetry(home,x) } catch { /* Unavailable telemetry cannot block a tool. */ }
  }
  // A new prompt ends the anonymous matching window. Rollout records
  // retain their own cumulative-counter identity across prompts.
  if (x.hook_event_name==='UserPromptSubmit' && !s.hookSample?.rollout) delete s.hookSample
  const direct = normalizeUsage(x.token_usage)
  const fresh = t?.usage && t.key!==s.tailKey
  const ids = {
    post:x.hook_event_name==='PostModelRequest',turn:identity(x.turn_id),
    model:identity(x.model ?? t?.model),
    request:identity(x.request_id ?? x.request?.id ?? x.token_usage?.request_id),
    response:identity(x.response_id ?? x.response?.id ?? x.token_usage?.response_id)
  }
  if ((fresh || (direct && ids.post)) && (ids.request || ids.response)) {
    const seen = rememberRequest(s,ids)
    // An older report must not update the current request's usage or metadata.
    if (seen && !fresh && (!s.hookSample || !sameRequest(s.hookSample,ids))) return false
  }
  const duplicate = direct && !fresh && repeated(s,x,direct,ids)
  const usage = fresh ? t.usage : duplicate ? undefined : direct
  if (duplicate && !s.hookSample.rollout) {
    // A matching ID may receive the breakdown after the counts. Merge
    // only supplied fields, without adding a sample or a controller step.
    if (cached(x.token_usage)!=null) s.usage.cached_input_tokens = direct.cached_input_tokens
    if (reasoning(x.token_usage)!=null) s.usage.reasoning_output_tokens = direct.reasoning_output_tokens
    s.hookSample.request ??= ids.request
    s.hookSample.response ??= ids.response
    s.hookSample.model ??= ids.model
  }
  if (fresh) s.tailKey = t.key
  recordUsage(s,usage,t?.model ?? x.model,t?.window ?? x.model_context_window)
  if (usage) s.hookSample = {...ids,rollout:!!fresh}
  return Boolean(usage)
}
