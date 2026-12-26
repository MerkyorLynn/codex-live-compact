import fs from 'node:fs'
import { basename, join } from 'node:path'
import { isWithinDir, realPath, regular, session, digest } from './shadow.js'

const positive = v => Number.isSafeInteger(v) && v > 0
const count = v => positive(v) ? v : 0
export function normalizeUsage(u) {
  const input = u?.input_tokens ?? u?.prompt_tokens
  if (!positive(input)) return
  return {
    input_tokens:input,
    cached_input_tokens:count(u.cached_input_tokens ?? u.cached_tokens ??
      u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens),
    output_tokens:count(u.output_tokens ?? u.completion_tokens),
    reasoning_output_tokens:count(u.reasoning_output_tokens ?? u.output_tokens_details?.reasoning_tokens ??
      u.completion_tokens_details?.reasoning_tokens)
  }
}
export function recordUsage(s,usage,model,window) {
  if (typeof model === 'string' && model.length <= 256 && model) s.model = model
  if (positive(window)) s.window = window
  if (!usage) return
  s.latest = usage.input_tokens
  s.usage = usage
  s.samples = (s.samples || 0)+1
}

// Never load a full rollout on the hot path. Ignore partial writes and a split first line.
export function readTelemetry(home,x) {
  const path = realPath(x.transcript_path)
  const root = join(realPath(home),'sessions')
  if (!fs.lstatSync(root).isDirectory() || !isWithinDir(path,root) ||
      !basename(path).startsWith('rollout-') || !basename(path).endsWith('-'+session(x.session_id)+'.jsonl'))
    throw Error('Foreign rollout')
  const st = regular(path)
  const fd = fs.openSync(path,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  let tail
  const start = Math.max(0,st.size-256*1024)
  try {
    const opened = fs.fstatSync(fd)
    if (opened.dev!==st.dev || opened.ino!==st.ino || opened.nlink!==1) throw Error('File changed')
    const buf = Buffer.alloc(st.size-start)
    tail = buf.subarray(0,fs.readSync(fd,buf,0,buf.length,start))
  } finally { fs.closeSync(fd) }
  const result = {}
  let pos = start ? tail.indexOf(10)+1 : 0
  if (start && !pos) return result
  while (pos < tail.length) {
    const end = tail.indexOf(10,pos)
    const offset = start+pos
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
export function hookUsage(home,x,s) {
  let t
  if (x.transcript_path) {
    try { t = readTelemetry(home,x) } catch { /* Unavailable telemetry cannot block a tool. */ }
  }
  const direct = normalizeUsage(x.token_usage)
  const fresh = t?.usage && t.key!==s.tailKey
  const duplicate = t?.usage && direct && JSON.stringify(t.usage)===JSON.stringify(direct)
  const usage = fresh ? t.usage : duplicate ? undefined : direct
  if (fresh) s.tailKey = t.key
  recordUsage(s,usage,t?.model ?? x.model,t?.window ?? x.model_context_window)
  return Boolean(usage)
}
