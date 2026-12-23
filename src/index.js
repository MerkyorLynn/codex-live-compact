import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { state, session } from './shadow.js'
import { bridge } from './bridge.js'
import { archive } from './ingress.js'
import { rewrite } from './shell-runner.js'
import { economics, tokens } from './penro-policy.js'

export function handle(home, x) {
  const id = session(x.session_id), event = x.hook_event_name
  const output = fields => ({ hookSpecificOutput: { hookEventName: event, ...fields } })
  if (event === 'PreToolUse') {
    const command = rewrite(home,x)
    return command ? output({ permissionDecision:'allow', updatedInput:{ command } }) : {}
  }
  if (event === 'PostModelRequest' && x.token_usage?.input_tokens > 0)
    state(home,id,s => { s.latest = x.token_usage.input_tokens })
  let additionalContext = ''
  if (event === 'PostToolUse') {
    if (x.tool_name === 'mcp__live_compact__live_compact_context') return {}
    const mcp = x.tool_name?.startsWith('mcp__')
    const raw = mcp ? JSON.stringify(x.tool_response) : x.tool_response
    if (typeof raw !== 'string' || !raw) return {}
    if (mcp) {
      const result = archive(home,id,Buffer.from(raw),{ mcp:true, failed:x.tool_response?.isError })
      if (result) additionalContext = '[shadow:' + result.target + '] MCP result retained. Recall via live_compact_context read.\n'
    }
    state(home,id,s => {
      s.noise = (s.noise || 0) + tokens(raw)
      if (economics(s).stageGain > 0 && Date.now() - (s.lastNotice || 0) >= 120000 &&
          s.noise - (s.lastNoise || 0) >= 3000) {
        s.lastNotice = Date.now()
        s.lastNoise = s.noise
        s.notices = (s.notices || 0) + 1
        additionalContext += '<live_compact_notice>At the next stable boundary use live_compact_context checkpoint. Preserve decisions, constraints, failures, evidence and next actions. Use find or read for exact lines.</live_compact_notice>'
      }
    })
  } else additionalContext = bridge(home,x)
  return additionalContext ? output({ additionalContext }) : {}
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(handle(process.argv[2], JSON.parse(fs.readFileSync(0,'utf8'))))) }
  catch { console.log(JSON.stringify({ systemMessage:'Live Compact could not process this event. No replacement was made.' })) }
}
