import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { realPath, samePath, state, session, hookError } from './shadow.js'
import { observe, sanitizedError } from './diagnostics.js'
import { bridge } from './bridge.js'
import { archiveOutput } from './ingress.js'
import { evaluateRewrite, rewrite } from './shell-runner.js'
import { rawField } from './json-spans.js'
import { tokens } from './preview.js'
import { fenceRollout, hookSettings, hookUsage, recordHostSettings } from './telemetry.js'
import { applyHostConfig } from './config.js'
import { decide, policy, userTurn, observeRead, usableWindow } from './session-policy.js'
import { POLICY_PRIORS } from './penro-policy.js'
import { adoptProxyModel, invalidateStaleAuthorization, proxyActive } from './projection.js'

function node(s,kind,size) {
  const nodes = s.nodes ??= []
  s.sequence = (s.sequence || 0)+1
  nodes.push({id:'r'+s.sequence,kind,tokens:size,complete:true})
  if (nodes.length>512) nodes.shift()
}
function hookNotice(s,fresh=true) {
  if (fresh) {
    // Save the bounded growth history before this sample. Corrections can
    // change a positive delta to zero or evict the oldest delta and back.
    const before = s.policy, est = before?.est
    if (s.latest && s.hookSample && est?.prevLatest!=null)
      s.hookSample.baseline = {input:est.prevLatest,deltas:est.deltas.slice()}
    decide(s,s.nodes || [])
    // An ID bridge can later prove this was a second report of one request.
    // Record only effects of an actual hook decision, never proxy/frozen usage.
    if (s.latest && s.hookSample) {
      const sample = s.hookSample
      if (s.usage.output_tokens) sample.work = s.nodes.at(-1).id
      if (before?.postFoldRemaining>0) sample.freezeUntil = s.steps+s.policy.postFoldRemaining
      else for (const key of ['rentDone','rentActive','rentSummary','rentMixed']) {
        const charged = s.policy[key]-(before?.[key] ?? 0)
        if (charged>0) (sample.rent ??= {})[key] = charged
      }
    }
  } else {
    // Recheck the corrected measurement without observing another step,
    // expiring trials, charging rent or consuming the post-fold cooldown.
    const {cfg,est} = policy(s)
    const cap = cfg.readHardCapTokens ?? POLICY_PRIORS.DEFAULT_READ_HARD_CAP
    const base = s.hookSample.baseline
    if (base && est.prevLatest!==s.latest) {
      const delta = Math.min(cap,s.latest-base.input)
      est.deltas = delta>0 ? [...base.deltas,delta].slice(-POLICY_PRIORS.DELTA_WINDOW_LEN) : base.deltas.slice()
    }
    est.prevLatest = s.latest
    s.brakingMargin = est.getBrakingMargin(cfg.usableWindow,cap)
  }
  // Append-only hooks cannot act on the controller's history-edit suggestions.
  const window = usableWindow(s)
  const {preset,regime} = s.policy.cfg
  if (preset==='paper-v1' && (regime==='local' || regime==='flat') && s.latest+s.brakingMargin<window) return ''
  if (!s.latest || s.checkpointNotified ||
      (s.latest < window * 0.72 && s.latest + (s.brakingMargin || 0) < window * 0.85)) return ''
  s.checkpointNotified = true
  s.notices = (s.notices || 0)+1
  return checkpointNotice
}
const checkpointNotice = '<live_compact_notice>Context is near native compaction. At a stable boundary use live_compact_context checkpoint. Preserve constraints, decisions, failures, files and next actions. Use read or find for exact evidence.</live_compact_notice>'
// Codex records tool-hook context before the matching output. Keep only IDs
// until the next prompt; a single tool finishing is not a batch boundary.
function takeToolNotices(s) {
  const lines = []
  if (s.pendingCheckpoint) lines.push(checkpointNotice)
  for (const target of s.pendingMcpTargets ?? [])
    lines.push('[shadow:'+target+'] MCP result retained. Recall via live_compact_context read.')
  delete s.pendingCheckpoint
  delete s.pendingMcpTargets
  return lines.length ? lines.join('\n')+'\n' : ''
}
// Even the keys of a tool input can contain private data. Keep only fixed
// protocol vocabulary and never copy arguments or the replacement command.
const tools = new Set(['Bash','exec_command','tools.exec_command','shell_command','Read','Write','Edit',
  'apply_patch','write_stdin','read_file','live_compact_context','mcp__live_compact__live_compact_context'])
const modes = new Set(['default','acceptEdits','dontAsk','plan','bypassPermissions','auto','never','on-request','on-failure','untrusted'])
const keys = new Set(['cmd','command','workdir','cwd','tty','run_in_background','background','description',
  'timeout','timeout_ms','max_output_tokens','yield_time_ms','login','shell','env','sandbox_permissions',
  'additional_permissions','prefix_rule','justification','path','file_path','action'])
function preToolDiagnostic(x,{change,reason}) {
  const input = x.tool_input
  return {
    at:Date.now(),toolName:tools.has(x.tool_name) ? x.tool_name : 'other',
    inputKeys:input && typeof input==='object' ? Object.keys(input).filter(k=>keys.has(k)).slice(0,16) : [],
    permissionMode:modes.has(x.permission_mode) ? x.permission_mode : null,
    rewrote:Boolean(change?.updatedInput),permissionDecision:change?.permissionDecision ?? null,reason
  }
}
function updateUsage(home,x,s) {
  if (s.disabled) return ''
  if (proxyActive(s)) {
    // The proxy owns usage, but a hook may announce the next model first.
    hookUsage(home,x,s,{settingsOnly:true,adoptModel:adoptProxyModel})
    invalidateStaleAuthorization(s)
    return ''
  }
  const prior = s.latest, cache = s.observedCacheReads, ceiling = s.policy?.cfg?.usableWindow
  const fresh = hookUsage(home,x,s)
  if (s.frozen) return ''
  if (x.hook_event_name==='UserPromptSubmit') {
    userTurn(s)
    node(s,'user',tokens(String(x.prompt || '')))
  }
  if (!fresh) {
    if (!s.latest || !s.hookSample || s.hookSample.sequence!==(s.hookPrompt?.sequence || 0)) return ''
    if (prior===s.latest && cache===s.observedCacheReads && ceiling===usableWindow(s)) return ''
  } else if (s.usage.output_tokens) node(s,'work',s.usage.output_tokens)
  return hookNotice(s,fresh)
}
export function handle(home,x,win=process.platform==='win32',source) {
  const event = x.hook_event_name
  // Hosts may dispatch this hook for the inspection itself. Leave both
  // session state and the independent lifecycle diagnostic untouched.
  if (event==='PreToolUse' && x.tool_name?.endsWith?.('live_compact_context') &&
      x.tool_input?.action==='stats') return {}
  if (x.review_only===true) return event==='PreToolUse' ? processHook(home,x,win) : {}
  try {
    const diagnostics = {}
    const result = processHook(home,x,win,source,diagnostics)
    const out = result.hookSpecificOutput
    observe(home,x.session_id,{event,
      rewrite:event==='PreToolUse' ? !!out?.updatedInput : undefined,
      committed:diagnostics.archived})
    return result
  } catch (err) {
    observe(home,x.session_id,{event,rewrite:event==='PreToolUse' ? false : undefined,error:sanitizedError(err,'hook')})
    throw err
  }
}
function processHook(home,x,win,source,diagnostics={}) {
  const id = session(x.session_id), event = x.hook_event_name
  const output = fields => ({hookSpecificOutput:{hookEventName:event,...fields}})
  if (event==='PreToolUse' && x.review_only===true) {
    const change = rewrite(home,x,undefined,win)
    return change ? output(change) : {}
  }
  let additionalContext = ''
  if (['PostModelRequest','PreToolUse','UserPromptSubmit'].includes(event)) {
    let change
    const s = state(home,id,s=>{
      additionalContext = updateUsage(home,x,s)
      if (event==='UserPromptSubmit' && !s.disabled && !s.frozen && !proxyActive(s))
        additionalContext = takeToolNotices(s)+additionalContext
      if (event==='PreToolUse') {
        // Usage-only samples without a tool are not dispatches.
        if (additionalContext && (x.tool_name || x.tool_use_id)) {
          s.pendingCheckpoint = true
          additionalContext = ''
        }
        const result = evaluateRewrite(home,x,s,win)
        change = result.change
        delete s.beforeStats // legacy snapshot from earlier stats hooks
        s.lastPreToolUse = preToolDiagnostic(x,result)
      }
    })
    if (s.disabled) return {}
    if (event==='PreToolUse') {
      return change || additionalContext ? output({...change,...(additionalContext && {additionalContext})}) : {}
    }
    if (s.frozen) return {}
  } else if (['SessionStart','PostToolUse','PreCompact','PostCompact'].includes(event)) {
    // A hook can carry updated limits without reporting a new model request.
    const {model,window,autoCompactLimit} = hookSettings(x)
    if (model || window || autoCompactLimit || x.cwd || event==='SessionStart' || event==='PostToolUse') state(home,id,s=>{
      if (s.disabled) return
      const cwd = event==='SessionStart' && (model || window || autoCompactLimit) ? fenceRollout(home,x,s) : undefined
      applyHostConfig(home,s,x.cwd ?? cwd)
      const connected = proxyActive(s)
      if (connected) adoptProxyModel(s,model)
      recordHostSettings(s,{model:connected ? undefined : model,window,autoCompactLimit})
      if (connected) invalidateStaleAuthorization(s)
    })
  }
  if (event==='PostToolUse') {
    if (x.tool_name?.endsWith('live_compact_context')) return {}
    const mcp = x.tool_name?.startsWith('mcp__')
    const raw = mcp ? (source && rawField(source,'tool_response')) ?? JSON.stringify(x.tool_response) : x.tool_response
    if (typeof raw !== 'string' || !raw) return {}
    state(home,id,s=>{
      if (s.disabled || s.frozen || proxyActive(s)) return
      const failed = Boolean(x.tool_response?.isError || x.tool_response?.exit_code || x.exit_code ||
        /(?:exit code |exited with code )[1-9]/i.test(raw))
      observeRead(s,x.tool_name,x.tool_input,failed)
      if (mcp) {
        const result = archiveOutput(home,id,s,Buffer.from(raw),{mcp:true,failed})
        if (result) {
          diagnostics.archived = true
          s.pendingMcpTargets = [...(s.pendingMcpTargets ?? []),result.target].slice(-8)
        }
      }
      node(s,'work',tokens(raw))
      // With no rollout yet, use visible nodes until provider measurements arrive.
      if (!s.latest && hookNotice(s)) s.pendingCheckpoint = true
    })
    return {}
  } else if (event!=='PostModelRequest') {
    const s = state(home,id)
    if (s.disabled || (s.frozen && event!=='PostCompact')) return {}
    additionalContext += bridge(home,x) || ''
  }
  return additionalContext ? output({additionalContext}) : {}
}
if (process.argv[1] && samePath(realPath(process.argv[1]), realPath(fileURLToPath(import.meta.url)))) {
  let parsed
  try {
    const source = fs.readFileSync(0,'utf8')
    parsed = JSON.parse(source)
    console.log(JSON.stringify(handle(process.argv[2],parsed,process.platform==='win32',source)))
  } catch (err) {
    if (parsed?.session_id && process.argv[2] && parsed.review_only!==true && err?.code!=='ESHADOWACL') {
      try {
        state(process.argv[2], session(parsed.session_id), s => {
          s.lastHookError = hookError(parsed.hook_event_name,err?.message)
        })
      } catch { /* best-effort diagnostic only */ }
    }
    console.log(JSON.stringify({systemMessage:'Live Compact could not process this event. No replacement was made.'}))
  }
}
