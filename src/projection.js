import { digest, state, vault, targetId } from './shadow.js'
import { tokens, preview } from './preview.js'
import { readable } from './penro-structure-view.js'
import { compacted, decide, observeRead, userTurn } from './session-policy.js'
import { archiveOutput } from './ingress.js'
import { directoryText } from './bridge.js'
import { failedCalls } from './penro-read-targets.js'

export function proxyActive(s) {
  if (!s.proxy?.pid) return false
  try { process.kill(s.proxy.pid,0); return true } catch { return false }
}
const size = value => tokens(JSON.stringify(value))
const sum = nodes => nodes.reduce((n,g)=>n+g.tokens,0)
const calls = item => item.type==='function_call' || item.type==='custom_tool_call'
  ? [{id:item.call_id,name:item.name,args:item.arguments ?? item.input}]
  : (item.tool_calls || []).map(c=>({id:c.id,name:c.function?.name,args:c.function?.arguments}))
const isResult = m => m.role==='tool' || ['function_call_output','custom_tool_call_output'].includes(m.type)
const resultId = m => m.tool_call_id ?? m.call_id
const signed = m => m.encrypted_content || m.signature || m.reasoning_signature ||
  Array.isArray(m.content) && m.content.some(v=>v?.signature || v?.encrypted_content)
const instructions = m => ['system','developer'].includes(m.role)

// A single group covers parallel calls and every response, even in reverse order.
// Prefix chaining disambiguates identical messages and pins edits to one lineage.
export function wireGroups(items,format,guard='auto') {
  if (!['auto','on','off'].includes(guard)) throw Error('Invalid append-only guard')
  const seen = new Set(), pending = new Set(), groups = []
  let chain = format, batch = []
  const active = items.findLastIndex(m=>m.role==='user')
  const protectedTurn = guard==='auto' && items.slice(Math.max(active,0)).some(signed)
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
    const locked = guard==='on' || batch.some(instructions) || i===active ||
      (protectedTurn && i>=active)
    groups.push({id:'r'+chain.slice(0,20),kind,locked,active:i>=active,items:batch,tokens:size(batch)})
    batch = []
  }
  if (pending.size) throw Error('Missing tool result')
  return groups
}

function summaryItem(text,target) {
  return {role:'assistant',content:text+'\n'+directoryText([target+' · live_compact_context read'])}
}
function replay(groups,edits) {
  const nodes = groups.slice()
  for (const {ids,text,target,correction} of edits || []) {
    const start = nodes.findIndex(g=>g.id===ids[0])
    if (start<0 || !ids.every((id,i)=>nodes[start+i]?.id===id)) continue
    // A retry or a truncated branch can make an old prompt the current one.
    if (nodes.slice(start,start+ids.length).some(n=>n.active && n.kind==='user')) continue
    const priorText = correction && typeof nodes[start]?.items?.[0]?.content==='string'
      ? nodes[start].items[0].content.split('\n<penro_directory>')[0].trim()+'\nFactual correction: '+text
      : text
    const items = priorText===null ? [] : [summaryItem(priorText,target)]
    const replacements = items.length ? [{id:target,kind:'summary',items,tokens:size(items),
      active:nodes[start].active,locked:nodes.slice(start,start+ids.length).some(n=>n.locked)}] : []
    nodes.splice(start,ids.length,...replacements)
  }
  return nodes
}
function ingress(home,id,s,g,learn) {
  const lookup = new Map(g.items.flatMap(calls).map(c=>[c.id,c]))
  if (!lookup.size) return
  const failures = failedCalls(g.items.filter(isResult).map(m=>{
    const text = m.output ?? m.content
    return {resultFor:resultId(m),isError:m.isError || m.status==='failed' ||
      text?.isError || typeof text==='string' && /(?:exit code |exited with code )[1-9]|"isError"\s*:\s*true/i.test(text)}
  }))
  g.items = g.items.map(m=>{
    if (!isResult(m)) return m
    const call = lookup.get(resultId(m))
    const failed = failures.has(call.id)
    if (learn) observeRead(s,call.name,call.args,failed)
    if (call.name?.endsWith('live_compact_context') ||
        (call.name==='exec' && call.args?.includes('live_compact_context'))) return m
    const field = m.role==='tool' ? 'content' : 'output'
    const value = m[field]
    if (value==null) return m
    const text = typeof value==='string' ? value : JSON.stringify(value)
    if (text.includes('[shadow:')) return m
    const key = digest(g.id+'\n'+call.id)
    const bytes = Buffer.from(text)
    const target = s.wire?.[key]
    if (target) {
      const sample = preview(text,target,bytes.length)
      const v = vault(home,id)
      if (!v.has(target)) v.put(target,bytes,{inline:Buffer.byteLength(sample),mcp:true,wire:true})
      return {...m,[field]:sample}
    }
    if (s.frozen || g.locked) return m
    const stored = archiveOutput(home,id,s,bytes,{mcp:true,wire:true,failed})
    if (!stored) return m
    s.wire ??= {}
    s.wire[key] = stored.target
    return {...m,[field]:stored.sample}
  })
  g.tokens = size(g.items)
}

const describe = ({id,kind,tokens,locked,active})=>({id,kind,tokens,locked,active,complete:!locked})
export function project(home,id,format,items,{instance,request,guard,model,window}) {
  const groups = wireGroups(items,format,guard)
  const raw = new Map(groups.map(g=>[g.id,g.items]))
  let result, obsolete
  state(home,id,s=>{
    if (proxyActive(s) && s.proxy.instance!==instance) throw Error('Session bound to another proxy')
    const previous = s.proxy
    const nodes = replay(groups,s.edits)
    const turn = groups.findLast(g=>g.kind==='user')?.id
    const changed = turn!==previous?.turn
    if (!s.frozen && changed) {
      userTurn(s)
      s.strikes = 0
      delete s.outstanding
    }
    if (typeof model==='string' && model.length<=256) s.model = model
    if (Number.isSafeInteger(window) && window>0) s.window = window
    const seen = new Set(previous?.nodes.map(n=>n.id))
    for (const g of nodes) ingress(home,id,s,g,!s.frozen && !seen.has(g.id))
    const outgoing = nodes.flatMap(g=>g.items)
    const meta = nodes.map(describe)
    const fingerprint = digest(JSON.stringify(meta))
    // The MCP process needs a bounded, integrity-checked copy of editable sources.
    const v = vault(home,id)
    let snapshot = previous?.snapshot
    if (s.frozen || guard==='on') {
      obsolete = snapshot
      snapshot = undefined
    } else if (previous?.fingerprint!==fingerprint || !snapshot || !v.has(snapshot)) {
      obsolete = snapshot
      snapshot = targetId('compact')
      const body = nodes.map(n=>n.locked ? null : raw.get(n.id) ?? n.items)
      v.put(snapshot,JSON.stringify(body),{transient:true})
    }
    s.proxy = {pid:process.pid,instance,request,format,guard,turn,nodes:meta,fingerprint,snapshot}
    const eligible = !s.frozen && guard!=='on' && !items.slice(Math.max(0,items.findLastIndex(m=>m.role==='user'))).some(m=>guard==='auto' && signed(m))
    if (eligible && previous?.fingerprint!==fingerprint) {
      const d = decide(s,meta)
      if (s.outstanding) {
        s.strikes = (s.strikes || 0)+1
        delete s.outstanding
      }
      if (d.shouldNotify && !(s.strikes>=2)) {
        const notice = '<live_compact_notice>'+d.notice+' Use live_compact_context replace with changes [{start_id,end_id,text}]. Eligible groups: '+
          d.authorizedIds.slice(0,24).join(', ')+'</live_compact_notice>'
        outgoing.push({role:'user',content:notice})
        s.outstanding = fingerprint
        s.notices = (s.notices || 0)+1
      }
    }
    wireGroups(outgoing,format,'off')
    result = outgoing
  })
  if (obsolete) vault(home,id).discardSnapshot(obsolete)
  return result
}

function ranges(nodes,args,preset='latest') {
  let changes = args.changes ?? args.ranges
  if (!changes) {
    const first = nodes.findIndex(g=>!g.locked && !g.active)
    const start = first<0 ? nodes.findIndex(g=>!g.locked) : first
    let end = start
    while (nodes[end+1] && !nodes[end+1].locked && nodes[end+1].active===nodes[start]?.active) end++
    changes = [{start_id:args.start_id ?? args.start ?? nodes[start]?.id,
      end_id:args.end_id ?? args.end ?? (args.start_id==null && args.start==null ? nodes[end]?.id : undefined),
      text:args.text===undefined ? args.summary : args.text,
      ...(args.correction!==undefined && {correction:args.correction}),
      ...(args.override!==undefined && {override:args.override})}]
  }
  if (!Array.isArray(changes) || !changes.length || changes.length>64) throw Error('Provide 1–64 ranges')
  const locate = key=>Number.isSafeInteger(key) ? key : nodes.findIndex(g=>g.id===key)
  const used = new Set()
  return changes.map(c=>{
    for (const flag of ['correction','override']) {
      if (Object.hasOwn(c,flag) && (preset!=='experimental' || typeof c[flag]!=='boolean'))
        throw Error('Expected boolean correction or override in experimental only')
    }
    const start = locate(c.start_id ?? c.start)
    const end = locate(c.end_id ?? c.end ?? start)
    if (start<0 || end<start || end>=nodes.length) throw Error('Unknown or reversed range')
    const selected = nodes.slice(start,end+1)
    for (const g of selected) {
      if (g.locked) throw Error('Protected range. Keep instructions, active prompt and signed reasoning intact.')
      if (used.has(g.id)) throw Error('Overlapping ranges')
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
  if (s.frozen) throw Error('Session frozen')
  const {nodes,snapshot,guard} = s.proxy
  if (guard==='on' || !snapshot) throw Error('Append-only guard active or snapshot unavailable')
  const edits = ranges(nodes,args,s.preset || 'latest')
  const v = vault(home,id)
  const source = JSON.parse(v.get(snapshot).body)
  const selected = edits.flatMap(e=>e.selected)
  const summaries = selected.filter(g=>g.kind==='summary')
  const replacements = edits.map(e=>({
    ids:e.selected.map(g=>g.id),target:targetId('fold'),text:e.text,
    ...(e.correction && {correction:true}),...(e.override && {override:true})
  }))
  const prior = new Map(nodes.map((n,i)=>[n.id,source[i]]))
  const next = replay(nodes,replacements)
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
  delete s.proxy.fingerprint
  s.edits ??= []
  s.edits.push(...replacements)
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
export function disconnect(home,id,instance) {
  let old
  state(home,id,s=>{
    if (s.proxy?.instance!==instance) return
    old = s.proxy.snapshot
    delete s.proxy
  })
  if (old) vault(home,id).discardSnapshot(old)
}
