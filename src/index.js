import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { realPath, samePath, state, session } from './shadow.js'
import { bridge } from './bridge.js'
import { archiveOutput } from './ingress.js'
import { rewrite } from './shell-runner.js'
import { tokens } from './preview.js'
import { hookUsage, readTelemetry } from './telemetry.js'
import { decide, userTurn, observeRead, usableWindow } from './session-policy.js'
import { proxyActive } from './projection.js'

function node(s,kind,size) {
  const nodes = s.nodes ??= []
  s.sequence = (s.sequence || 0)+1
  nodes.push({id:'r'+s.sequence,kind,tokens:size,complete:true})
  if (nodes.length>512) nodes.shift()
}
function hookNotice(s) {
  decide(s,s.nodes || [])
  // Append-only hooks cannot act on the controller's history-edit suggestions.
  const window = usableWindow(s)
  if (!s.latest || s.checkpointNotified ||
      (s.latest < window * 0.72 && s.latest + (s.brakingMargin || 0) < window * 0.85)) return ''
  s.checkpointNotified = true
  s.notices = (s.notices || 0)+1
  return '<live_compact_notice>Context is near native compaction. At a stable boundary use live_compact_context checkpoint. Preserve constraints, decisions, failures, files and next actions. Use read or find for exact evidence.</live_compact_notice>'
}
export function handle(home,x) {
  const id = session(x.session_id), event = x.hook_event_name
  const output = fields => ({hookSpecificOutput:{hookEventName:event,...fields}})
  let additionalContext = ''
  if (['PostModelRequest','PreToolUse','UserPromptSubmit'].includes(event)) {
    const s = state(home,id,s=>{
      if (s.disabled) return
      if (proxyActive(s)) {
        // The proxy owns usage. Codex may be the only source of the usable window.
        if (x.transcript_path) {
          try {
            const {window} = readTelemetry(home,x)
            if (window) s.window = window
          } catch { /* The active provider can still report its window. */ }
        }
        return
      }
      const fresh = hookUsage(home,x,s)
      if (s.frozen) return
      if (event==='UserPromptSubmit') {
        userTurn(s)
        node(s,'user',tokens(String(x.prompt || '')))
      }
      if (fresh) {
        if (s.usage.output_tokens) node(s,'work',s.usage.output_tokens)
        additionalContext = hookNotice(s)
      }
    })
    if (s.disabled) return {}
    if (event==='PreToolUse') {
      const change = rewrite(home,x,s)
      return change || additionalContext ? output({...change,...(additionalContext && {additionalContext})}) : {}
    }
    if (s.frozen) return {}
  }
  if (event==='PostToolUse') {
    if (x.tool_name?.endsWith('live_compact_context')) return {}
    const mcp = x.tool_name?.startsWith('mcp__')
    const raw = mcp ? JSON.stringify(x.tool_response) : x.tool_response
    if (typeof raw !== 'string' || !raw) return {}
    state(home,id,s=>{
      if (s.disabled || s.frozen || proxyActive(s)) return
      const failed = Boolean(x.tool_response?.isError || x.tool_response?.exit_code || x.exit_code ||
        /(?:exit code |exited with code )[1-9]/i.test(raw))
      observeRead(s,x.tool_name,x.tool_input,failed)
      if (mcp) {
        const result = archiveOutput(home,id,s,Buffer.from(raw),{mcp:true,failed})
        if (result) additionalContext = '[shadow:'+result.target+'] MCP result retained. Recall via live_compact_context read.\n'
      }
      node(s,'work',tokens(raw))
      // With no rollout yet, use visible nodes until provider measurements arrive.
      if (!s.latest) additionalContext += hookNotice(s)
    })
  } else if (event!=='PostModelRequest') {
    const s = state(home,id)
    if (s.disabled || s.frozen) return {}
    additionalContext += bridge(home,x) || ''
  }
  return additionalContext ? output({additionalContext}) : {}
}
if (process.argv[1] && samePath(realPath(process.argv[1]), fileURLToPath(import.meta.url))) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(0,'utf8'))
    console.log(JSON.stringify(handle(process.argv[2], parsed)))
  } catch (err) {
    if (parsed?.session_id && process.argv[2]) {
      try {
        state(process.argv[2], session(parsed.session_id), s => {
          s.lastHookError = {
            event: String(parsed.hook_event_name || 'unknown').slice(0, 64),
            message: String(err?.message || err).slice(0, 160),
            at: Date.now()
          }
        })
      } catch { /* best-effort diagnostic only */ }
    }
    console.log(JSON.stringify({systemMessage:'Live Compact could not process this event. No replacement was made.'}))
  }
}
