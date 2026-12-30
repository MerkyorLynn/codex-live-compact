import { digest, state, vault, targetId } from './shadow.js'
import { tokens, preview } from './preview.js'
import { readable } from './penro-structure-view.js'
import { compacted, decide, effectiveLatest, observeRead, revokeAuthorization, userTurn, proxyActive, policyConfig,
  sessionSettings, TARGETED_READ_BYTES } from './session-policy.js'
import { controllerSettings, occupancyEligibility, validateDeletionBoundary,
  MAX_ECON_FOLD_CHANGES, MAX_FOLD_CHANGES } from './penro-policy.js'
import { isZeroCostCard, normalizeModelId } from './penro-rates.js'
import { applyHostConfig } from './config.js'
import { recordHostSettings } from './telemetry.js'
import { archiveOutput } from './ingress.js'
import { directoryText } from './bridge.js'
import { targetedRead } from './commands.js'
import { failedCalls, isShellTool } from './penro-read-targets.js'

export { proxyActive }
const size = value => tokens(JSON.stringify(value))
const sum = nodes => nodes.reduce((n,g)=>n+g.tokens,0)
const calls = item => item.type==='function_call' || item.type==='custom_tool_call'
  ? [{id:item.call_id,name:item.name,args:item.arguments ?? item.input}]
  : (item.tool_calls || []).map(c=>({id:c.id,name:c.function?.name,args:c.function?.arguments}))
const isResult = m => m.role==='tool' || ['function_call_output','custom_tool_call_output'].includes(m.type)
const resultId = m => m.tool_call_id ?? m.call_id
function signed(m) {
  if (!m || typeof m!=='object') return false
  if (m.type==='redacted_thinking' || m.type==='signature' || m.type==='redacted' ||
      m.encrypted_content!=null || m.signature!=null || m.reasoning_signature!=null ||
      m.redacted_thinking!=null || (m.type==='reasoning' && (m.encrypted!=null || m.encryptedContent!=null))) return true
  const blocks = m.source?.replayState?.blocks
  return (Array.isArray(blocks) && blocks.some(signed)) ||
    (Array.isArray(m.content) && m.content.some(signed)) ||
    (Array.isArray(m.output) && m.output.some(signed))
}
const instructions = m => ['system','developer'].includes(m.role)

// A single group covers parallel calls and every response, even in reverse order.
// Prefix chaining disambiguates identical messages and pins edits to one lineage.
export function wireGroups(items,format,guard='auto') {
  return groupWire(items,format,guard).groups
}
function groupWire(items,format,guard='auto') {
  if (!['auto','on','off'].includes(guard)) throw Error('Invalid append-only guard')
  const seen = new Set(), pending = new Set(), groups = []
  let chain = format, batch = []
  const active = items.findLastIndex(m=>m?.role==='user')
  const lastProtectedIndex = guard==='auto' ? items.findLastIndex(signed) : -1
  for (const [i,m] of items.entries()) {
    if (!m || typeof m!=='object' || Array.isArray(m)) throw Error('Invalid wire item')
    if (m.type==='item_reference') throw Error('Use stateless input without server-managed references')
    if (format==='messages' ? (m.call_id || (m.tool_calls && m.role!=='assistant')) :
        (m.tool_calls || m.tool_call_id || m.role==='tool')) throw Error('Mismatched tool protocol')
    const request = calls(m)
    if (isResult(m)) {
      if (format==='messages' && m.role!=='tool') throw Error('Mismatched tool result')
      if (request.length || !pending.delete(resultId(m))) throw Error('Unpaired tool result')
    } else {
      if (pending.size && (!request.length || batch.some(isResult))) throw Error('Missing tool result')
      for (const call of request) {
        if (typeof call.id!=='string' || !call.id || seen.has(call.id)) throw Error('Invalid or duplicate call ID')
        seen.add(call.id)
        pending.add(call.id)
      }
    }
    batch.push(m)
    if (pending.size) continue
    chain = digest(chain+'\n'+JSON.stringify(batch))
    const kind = m.role==='user' ? 'user' : 'work'
    const first = i-batch.length+1
    const locked = guard==='on' || first<=lastProtectedIndex || batch.some(instructions) ||
      (first<=active && active<=i)
    groups.push({id:'r'+chain.slice(0,20),kind,locked,active:i>=active,items:batch,tokens:size(batch)})
    batch = []
  }
  if (pending.size) throw Error('Missing tool result')
  return {groups,protectedPrefix:guard==='on' || lastProtectedIndex>=0}
}

function summaryItem(text,target) {
  return {role:'assistant',content:text+'\n'+directoryText([target+' · live_compact_context read'])}
}
function replay(groups,edits,prior) {
  const nodes = groups.slice()
  for (const {ids,text,target,correction} of edits || []) {
    const start = nodes.findIndex(g=>g.id===ids[0])
    if (start<0 || !ids.every((id,i)=>nodes[start+i]?.id===id)) continue
    // Appended reasoning or a truncated retry can lock a formerly editable span.
    if (nodes.slice(start,start+ids.length).some(n=>n.locked)) continue
    // During an edit, the map holds metadata and the snapshot holds the summary text.
    const original = correction && (nodes[start].items ?? prior?.get(ids[0]))?.[0]?.content
    const priorText = typeof original==='string'
      ? original.split('\n<penro_directory>')[0].trim()+'\nFactual correction: '+text
      : text
    const items = priorText===null ? [] : [summaryItem(priorText,target)]
    const replacements = items.length ? [{id:target,kind:'summary',items,tokens:size(items),
      active:nodes[start].active,locked:false}] : []
    nodes.splice(start,ids.length,...replacements)
  }
  return nodes
}
function shellRead(call,m,value) {
  if (!isShellTool(call.name)) return false
  const exit = m.exit_code ?? value?.exit_code
  if (exit!==0 && (exit!=null || typeof value!=='string' ||
      !/^(?:Process exited with code 0|Exit code: 0)\s*$/im.test(value))) return false
  let args = call.args
  if (typeof args==='string') {
    try { args = JSON.parse(args) } catch { return false }
  }
  const cmd = args?.command ?? args?.cmd
  return typeof cmd==='string' && targetedRead(cmd)
}
function ingress(home,id,s,g,learn,protectedPrefix,changes,rawOutput) {
  if (g.locked) return
  const lookup = new Map(g.items.flatMap(calls).map(c=>[c.id,c]))
  if (!lookup.size) return
  const failures = failedCalls(g.items.filter(isResult).map(m=>{
    const text = m.output ?? m.content
    return {resultFor:resultId(m),isError:m.isError || m.status==='failed' ||
      text?.isError || m.exit_code || text?.exit_code || typeof text==='string' && /(?:exit code:? |exited with code )[1-9]|"isError"\s*:\s*true/i.test(text)}
  }))
  let wireBytes
  const reads = []
  const projectedItems = g.items.map((m,i)=>{
    if (!isResult(m)) return m
    const call = lookup.get(resultId(m))
    const failed = failures.has(call.id)
    if (learn) observeRead(s,call.name,call.args,failed)
    if (call.name?.endsWith('live_compact_context') ||
        (call.name==='exec' && typeof call.args==='string' && call.args.includes('live_compact_context'))) return m
    const field = m.role==='tool' ? 'content' : 'output'
    const value = m[field]
    // Block arrays are a protocol type. Never turn files, images or their
    // neighboring text into a scalar preview.
    if (value==null || Array.isArray(value)) return m
    const replace = sample => {
      const item = {...m,[field]:sample}
      changes?.set(item,{original:m,field})
      // Round once per group, even when several parallel results change.
      wireBytes ??= Buffer.byteLength(JSON.stringify(g.items))
      wireBytes += Buffer.byteLength(JSON.stringify(sample))-Buffer.byteLength(JSON.stringify(value))
      const projected = Math.ceil(wireBytes/4)
      s.proxy.wireTokens += projected-g.tokens
      g.tokens = projected
      return item
    }
    const raw = typeof value==='object' ? rawOutput?.(m,field) : undefined
    const text = typeof value==='string' ? value : raw ?? JSON.stringify(value)
    if (text.includes('[shadow:')) return m
    const bytes = Buffer.from(text)
    // Parsed objects can be identical even when their number lexemes differ.
    const key = digest(g.id+'\n'+call.id+(raw===undefined ? '' : '\n'+digest(bytes)))
    const target = s.wire?.[key]
    if (target) {
      const sample = preview(text,target,bytes.length)
      const v = vault(home,id)
      if (!v.has(target)) v.put(target,bytes,{inline:Buffer.byteLength(sample),mcp:true,wire:true})
      return replace(sample)
    }
    if (s.frozen) return m
    const pureRead = !failed && shellRead(call,m,value)
    const offload = () => {
      const stored = archiveOutput(home,id,s,bytes,{mcp:true,wire:true,failed,protectedPrefix,pureRead,
        code:pureRead ? 0 : undefined})
      if (!stored) return m
      s.wire ??= {}
      s.wire[key] = stored.target
      return replace(stored.sample)
    }
    // Results can arrive in either order. Apply the read floor after sibling previews.
    if (lookup.size>1 && pureRead && bytes.length<=TARGETED_READ_BYTES) {
      reads.push([i,offload])
      return m
    }
    return offload()
  })
  for (const [i,offload] of reads) projectedItems[i] = offload()
  g.items = projectedItems
}

const maxRanges = 64
// Policy lists summaries and work separately. Only map neighbors form a range.
function eligibleRuns(meta,ids,maxChanges) {
  const allowed = new Set(ids)
  const runs = []
  for (let i=0; i<meta.length; i++) {
    if (!allowed.has(meta[i].id)) continue
    // Bound the notice at whole runs, keeping the last ID copyable.
    if (runs.length===maxChanges) return 'Showing the first '+maxChanges+' runs. Eligible groups: '+runs.join(', ')
    const first = meta[i].id
    while (i+1<meta.length && allowed.has(meta[i+1].id)) i++
    const last = meta[i].id
    runs.push(first===last ? first : first+'..'+last)
  }
  return 'Eligible groups: '+runs.join(', ')
}

const describe = ({id,kind,tokens,locked,active})=>({id,kind,tokens,locked,active,complete:!locked})
function authorizationFingerprint(s) {
  const {history,wireTokens} = s.proxy
  const cfg = policyConfig(s)
  const {regime,rates,usableWindow,preset,cliff,cacheWriteMultiplier} = cfg
  const {lambda} = controllerSettings(cfg)
  const measured = history!=null && history===s.latestWireHistory
  const effectiveTokens = effectiveLatest(s,wireTokens)
  const eligibility = occupancyEligibility(cfg,effectiveTokens,s.brakingMargin || 0)
  // New usage must trigger a fresh decision on replay. The response to a
  // notice can still redeem it while its policy and pressure remain valid.
  const scope = digest(JSON.stringify([history,regime,rates,usableWindow,preset,cliff,cacheWriteMultiplier,lambda,eligibility]))
  const fingerprint = digest(JSON.stringify([scope,s.latest,measured,effectiveTokens]))
  return {scope,effectiveTokens,fingerprint,eligibility}
}
export function invalidateStaleAuthorization(s) {
  const view = s.proxy
  if (view?.overrides) view.overrides = sessionSettings(s)
  if (!view?.authorization && !view?.fingerprint) return
  const current = authorizationFingerprint(s)
  if (!view.fingerprint || view.scope!==current.scope ||
      (view.authorization && !current.eligibility[view.authorization.trigger])) {
    revokeAuthorization(s)
  } else if (view.effectiveTokens===current.effectiveTokens) {
    // Confirming the estimate (including the notice) is not another policy step.
    if (s.outstanding===view.fingerprint) s.outstanding = current.fingerprint
    view.fingerprint = current.fingerprint
  }
  return view.authorization
}
// A hook can announce a switch before the next wire request. A repeated
// request alias still refers to the canonical model learned from its response.
export function adoptProxyModel(s,model) {
  const view = s.proxy
  if (!model || model===view.requestedModel || normalizeModelId(model)===normalizeModelId(s.model)) return
  recordHostSettings(s,{model})
  view.requestedModel = model
  // A response still in flight belongs to the old request and must not
  // restore its model, price or limits after the handoff.
  delete view.request
  delete view.zeroRequestCost
  revokeAuthorization(s)
}
export function project(home,id,format,items,{instance,request,guard='auto',model,window,autoCompactLimit,cost,cwd,
    localUpstream=false,changes,rawOutput}) {
  const {groups,protectedPrefix} = groupWire(items,format,guard)
  const raw = new Map(groups.map(g=>[g.id,g.items]))
  let result, obsolete
  state(home,id,s=>{
    if (s.disabled) { result = items; return }
    if (s.proxy && s.proxy.instance!==instance) {
      if (proxyActive(s)) throw Error('Session bound to another proxy')
      obsolete = clearProjection(s)
    }
    const previous = s.proxy
    const nodes = replay(groups,s.edits)
    const turn = groups.findLast(g=>g.kind==='user')?.id
    const changed = turn!==previous?.turn
    applyHostConfig(home,s,cwd)
    // Compare successive request names so a repeated alias keeps the canonical
    // model, billing card and cache observations learned from its response.
    const requestedModel = recordHostSettings(s,{model,window,autoCompactLimit,cost},previous?.requestedModel)
    // Start with this request's replay, then account for each restored or new preview.
    s.proxy = {pid:process.pid,instance,request,requestedModel,format,guard,protectedPrefix,turn,localUpstream,wireTokens:sum(nodes)}
    // Until a hook supplies the project, MCP must refresh the same trusted layers.
    if (!s.configCwd) s.proxy.configCwd = process.cwd()
    s.proxy.overrides = sessionSettings(s)
    // Only this request's explicit zero overrides a catalog card echoed by the API or hook.
    if (s.proxy.overrides.billingMode!=='metered' && isZeroCostCard(cost)) s.proxy.zeroRequestCost = s.cost
    if (!s.frozen && changed) {
      userTurn(s)
      s.strikes = 0
      delete s.outstanding
    }
    const seen = new Set(previous?.nodes.map(n=>n.id))
    for (const g of nodes) {
      ingress(home,id,s,g,!s.frozen && !seen.has(g.id),protectedPrefix,changes,rawOutput)
    }
    const outgoing = nodes.flatMap(g=>g.items)
    const meta = nodes.map(describe)
    const history = digest(JSON.stringify(meta))
    // The MCP process needs a bounded, integrity-checked copy of editable sources.
    const v = vault(home,id)
    let snapshot = previous?.snapshot
    const eligible = !s.frozen && guard!=='on' && meta.some(n=>!n.locked)
    if (!eligible) {
      obsolete ??= snapshot
      snapshot = undefined
    } else if (previous?.history!==history || !snapshot || !v.has(snapshot)) {
      obsolete ??= snapshot
      snapshot = targetId('compact')
      const body = nodes.map(n=>n.locked ? null : raw.get(n.id) ?? n.items)
      v.put(snapshot,JSON.stringify(body),{transient:true})
    }
    Object.assign(s.proxy,{nodes:meta,history,snapshot,wireTokens:sum(meta)})
    const retry = eligible && previous?.history===history && previous.fingerprint && authorizationFingerprint(s)
    if (retry && retry.fingerprint===previous.fingerprint) {
      Object.assign(s.proxy,retry,{authorization:previous.authorization})
    } else if (eligible) {
      if (s.outstanding) {
        if (previous?.history!==history) s.strikes = (s.strikes || 0)+1
        delete s.outstanding
      }
      const d = decide(s,meta,{quiet:s.strikes>=2})
      // decide updates the estimator's braking margin for this very request.
      Object.assign(s.proxy,authorizationFingerprint(s))
      if (d.shouldNotify) {
        const {mode,maxChanges,authorizedIds,authorizedSummaryIds,authorizedWorkIds,foldOnlyAuthorized} = d
        const trigger = d.urgent ? 'urgent' : d.cliffTriggered ? 'cliff' : 'economic'
        s.proxy.authorization = {mode,trigger,maxChanges,authorizedIds,authorizedSummaryIds,authorizedWorkIds,foldOnlyAuthorized}
        const notice = '<live_compact_notice>'+d.notice+
          ' Use live_compact_context replace with source="policy" and changes [{start_id,text}]. Put each ID or A..B in start_id. '+
          'Use at most '+maxChanges+' changes. '+eligibleRuns(meta,d.authorizedIds,maxChanges)+'</live_compact_notice>'
        const item = {role:'user',content:notice}
        outgoing.push(item)
        // A notice is its own wire group and never part of editable history.
        s.proxy.noticeTokens = size([item])
        s.outstanding = s.proxy.fingerprint
        s.notices = (s.notices || 0)+1
      }
    }
    result = outgoing.length===items.length && outgoing.every((m,i)=>m===items[i]) ? items : outgoing
    if (result!==items) wireGroups(result,format,'off')
  })
  if (obsolete) vault(home,id).discardSnapshot(obsolete)
  return result
}

function ranges(nodes,args,preset='latest') {
  let changes = args.changes ?? args.ranges
  if (changes===undefined) {
    const first = nodes.findIndex(g=>!g.locked && !g.active)
    const start = first<0 ? nodes.findIndex(g=>!g.locked) : first
    let end = start
    while (nodes[end+1] && !nodes[end+1].locked && nodes[end+1].active===nodes[start]?.active) end++
    const implicit = args.start_id===undefined && args.start===undefined
    if (implicit && (args.end_id!==undefined || args.end!==undefined)) throw Error('Provide start_id with end_id. Use IDs from map.')
    if (implicit && start<0) throw Error('Protected range. No editable groups in map.')
    changes = [{start_id:implicit ? nodes[start].id : args.start_id ?? args.start,
      end_id:implicit ? nodes[end].id : args.end_id===undefined ? args.end : args.end_id,
      text:args.text===undefined ? args.summary : args.text,
      ...(args.correction!==undefined && {correction:args.correction}),
      ...(args.override!==undefined && {override:args.override})}]
  }
  if (!Array.isArray(changes) || !changes.length || changes.length>maxRanges) throw Error('Provide 1–'+maxRanges+' ranges')
  const locate = key=>Number.isSafeInteger(key) ? key : nodes.findIndex(g=>g.id===key)
  const used = new Set()
  return changes.map(c=>{
    if (!c || typeof c!=='object' || Array.isArray(c)) throw Error('Each range needs start_id and text.')
    for (const flag of ['correction','override']) {
      if (Object.hasOwn(c,flag) && (preset!=='experimental' || typeof c[flag]!=='boolean'))
        throw Error('Expected boolean correction or override in experimental only')
    }
    let a = c.start_id ?? c.start
    let b = c.end_id===undefined ? c.end : c.end_id
    if (typeof a==='string' && a.includes('..')) {
      if (b!==undefined) throw Error('Use A..B alone or separate start_id and end_id, never both.')
      const pair = /^\s*([^\s.]+)\s*\.\.\s*([^\s.]+)\s*$/.exec(a)
      if (!pair) throw Error('Invalid start_id range. Use A..B with two group IDs from map.')
      a = pair[1]
      b = pair[2]
    }
    if (typeof b==='string' && b.includes('..')) throw Error('end_id takes one ID. Put A..B in start_id alone.')
    const start = locate(a)
    if (start<0 || start>=nodes.length) throw Error('Unknown start_id. Choose the first group ID from the current map.')
    const end = b===undefined ? start : locate(b)
    if (end<0 || end>=nodes.length) throw Error('Unknown end_id. Choose the last group ID from the current map.')
    if (end<start) throw Error('Reversed range. Place start_id before end_id in map order.')
    const selected = nodes.slice(start,end+1)
    for (const g of selected) {
      if (g.locked) throw Error('Protected range. Keep instructions, active prompt and signed reasoning intact.')
      if (used.has(g.id)) throw Error('Overlapping ranges. Use each group at most once.')
      used.add(g.id)
    }
    if ((c.correction || c.override) && (selected.length!==1 || selected[0].kind!=='summary' || c.text===null || (c.correction && c.override)))
      throw Error('Choose one correction mode for one summary')
    if (c.text!==null && (typeof c.text!=='string' || !c.text.trim() || c.text.length>32000))
      throw Error('Provide compact text or null')
    return {start,end,selected,text:c.text,correction:Boolean(c.correction),override:Boolean(c.override)}
  })
}

export function replaceRanges(home,id,s,args) {
  if (s.disabled) throw Error('Session disabled. Use enable first.')
  if (s.frozen) throw Error('Session frozen')
  const {nodes,snapshot,guard} = s.proxy
  if (guard==='on') throw Error('Append-only guard active')
  const edits = ranges(nodes,args,sessionSettings(s).preset)
  if (args.source!==undefined && !['manual','policy'].includes(args.source)) throw Error('Invalid edit source')
  // Omitted source follows policy, even after a revocation or failed retry.
  const selected = edits.flatMap(e=>e.selected)
  if (args.source!=='manual') {
    // A hook or the upstream response may change the policy before the next request.
    applyHostConfig(home,s)
    const decision = invalidateStaleAuthorization(s)
    const allowed = new Set(decision?.authorizedIds)
    // Splitting a deletion across ranges must not conceal a gap in either
    // the authorized work sequence or the authorized summary sequence.
    const ids = selected.map(g=>g.id)
    const limit = decision?.maxChanges ?? (['urgent','cliff'].includes(decision?.mode) ? MAX_FOLD_CHANGES : MAX_ECON_FOLD_CHANGES)
    if (!decision || edits.length>limit ||
        !ids.every(id=>allowed.has(id)) || !validateDeletionBoundary(decision,ids))
      throw Object.assign(Error('Policy boundary. Use consecutive authorized groups from the current notice.'),
        {appliedToHistory:false})
  }
  if (!snapshot) throw Error('Snapshot unavailable. Refresh map after the next request.')
  const v = vault(home,id)
  const source = JSON.parse(v.get(snapshot).body)
  const summaries = selected.filter(g=>g.kind==='summary')
  const replacements = edits.map(e=>({
    ids:e.selected.map(g=>g.id),target:targetId('fold'),text:e.text,
    ...(e.correction && {correction:true}),...(e.override && {override:true})
  }))
  const prior = new Map(nodes.map((n,i)=>[n.id,source[i]]))
  const next = replay(nodes,replacements,prior)
  const kept = next.map(n=>n.items ?? prior.get(n.id))
  const newSnapshot = targetId('compact')
  for (const [i,edit] of edits.entries()) {
    const entry = replacements[i]
    const refs = replacements.filter(r=>r.text===null && r!==entry).map(r=>r.target)
    const lines = [JSON.stringify({summary:edit.text,sources:entry.ids,merged:refs})]
    const index = []
    for (const g of edit.selected) {
      const original = prior.get(g.id)
      if (!original) throw Error('Missing range source')
      const first = lines.length+1
      for (const line of readable(JSON.stringify(original)).split('\n')) lines.push(line)
      index.push(g.id+' #L'+first+'-L'+lines.length)
    }
    v.put(entry.target,lines.join('\n'),{title:edit.text?.slice(0,100) || 'Deleted span',index})
  }
  v.put(newSnapshot,JSON.stringify(kept),{transient:true})
  s.proxy.snapshot = newSnapshot
  s.proxy.nodes = next.map(describe)
  // Keep the in-flight wire measurement immutable until its usage arrives.
  s.proxy.editedWireTokens = sum(next)
  delete s.proxy.history
  s.edits ??= []
  s.edits.push(...replacements)
  s.replacementCalls = (s.replacementCalls || 0)+1
  s.replacements = (s.replacements || 0)+edits.length
  const summaryTokens = replacements.reduce((total,r)=>total+tokens(r.text || ''),0)
  compacted(s,{kind:!summaryTokens ? 'delete' : summaries.length ? 'fold' : 'append',
    pool:selected.every(g=>g.kind==='summary') ? 'fold' : selected.some(g=>g.active) ? 'active' : 'done',
    removedSummaryCount:summaries.length,removedSummaryTokens:sum(summaries),removedTokens:sum(selected),
    summaryTokens,compactionOutputTokens:s.usage?.output_tokens || undefined})
  return {appliedToHistory:true,mode:'projection-proxy',target:replacements[0].target,
    changes:replacements.map(r=>({sources:r.ids,target:r.target,replacement:r.text===null ? null : r.target})),
    previousSnapshot:snapshot}
}
export function clearProjection(s) {
  const snapshot = s.proxy?.snapshot
  if (s.latestWireTokens!=null || s.edits?.length) delete s.latest
  delete s.latestWireTokens
  delete s.latestWireHistory
  delete s.reportedLocal
  delete s.proxy
  delete s.outstanding
  return snapshot
}
export function disconnect(home,id,instance) {
  let old
  state(home,id,s=>{
    if (s.proxy?.instance!==instance) return
    old = clearProjection(s)
  })
  if (old) vault(home,id).discardSnapshot(old)
}
