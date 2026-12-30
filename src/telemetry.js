import fs from 'node:fs'
import { readHeader, digest } from './shadow.js'
import { openVerifiedRollout, rolloutHeader } from './bridge.js'
import { applyHostConfig, updateAutoCompactLimit } from './config.js'
import { normalizeModelId, resolveBillingRegime } from './penro-rates.js'
import { policy } from './session-policy.js'

const positive = v => Number.isSafeInteger(v) && v > 0
const validModel = model => typeof model==='string' && model.length<=256 && model.trim().length>0
const count = v => positive(v) ? v : 0
const cached = u => u.cached_input_tokens ?? u.cached_tokens ??
  u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens
const reasoning = u => u.reasoning_output_tokens ?? u.reasoning_tokens ??
  u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens
function usageDetails(raw) {
  return {output:raw.output_tokens ?? raw.completion_tokens,cacheRead:cached(raw),reasoning:reasoning(raw)}
}
export function usageCounts(u) {
  return {
    input_tokens:count(u.input_tokens ?? u.prompt_tokens),
    cached_input_tokens:count(cached(u)),
    output_tokens:count(u.output_tokens ?? u.completion_tokens),
    reasoning_output_tokens:count(reasoning(u))
  }
}
export function normalizeUsage(u) {
  if (positive(u?.input_tokens ?? u?.prompt_tokens)) return usageCounts(u)
}
export function normalizeCost(cost) {
  if (Number.isFinite(cost?.input) && Number.isFinite(cost.output)) {
    return Object.fromEntries(['input','output','cacheRead','cacheWrite']
      .filter(k=>Number.isFinite(cost[k])).map(k=>[k,cost[k]]))
  }
}
// Store normalized alias -> resolved name pairs in JSON. Comparing the two
// representatives makes the direction of a hook/request comparison immaterial.
function resolvedModel(model,aliasMap) {
  const key = normalizeModelId(model)
  if (aliasMap instanceof Map) return aliasMap.get(key) ?? model
  return aliasMap && Object.hasOwn(aliasMap,key) ? aliasMap[key] : model
}
export function sameModel(a,b,aliasMap) {
  return normalizeModelId(resolvedModel(a,aliasMap))===normalizeModelId(resolvedModel(b,aliasMap))
}
// modelAliases contains only configured or upstream-confirmed bindings.
// A startup guess can bridge a prompt and its first request, never a response.
function selectionAliases(s) {
  const pending = s.provisionalAlias
  return pending ? {[pending.name]:pending.target,...s.modelAliases} : s.modelAliases
}
const conflicts = (s,a,b) => a && b && !sameModel(a,b,selectionAliases(s))

// Until the first response, a new wire name could be a switch or an alias
// for the current model. Keep one displaced set of live limits under its own
// name. Only an actual resolution to that name can reclaim them.
function selectModel(s,model) {
  if (!model) return
  const current = s.ownerModel ?? s.model
  if (conflicts(s,current,model)) {
    delete s.provisionalAlias
    s.displacedLimits = {model:current,window:s.rollout?.window ? undefined : s.window,
      autoCompactLimit:s.rollout?.limit ? undefined : s.reportedAutoCompactLimit}
    delete s.window
    delete s.liveSettingsModel
    delete s.rollout?.window
    delete s.rollout?.limit
    updateAutoCompactLimit(s,{reportedAutoCompactLimit:undefined})
    delete s.cost
    delete s.reportedLocal
    delete s.latestWireHistory
    delete s.observedRequests
    delete s.observedCacheReads
    delete s.ownerTurn
  }
  s.model = resolvedModel(model,selectionAliases(s))
  if ((s.window && !s.rollout?.window) || (s.reportedAutoCompactLimit && !s.rollout?.limit))
    s.liveSettingsModel = s.model
}
function selectOwner(s,model) {
  selectModel(s,model)
  s.ownerModel = s.model
}

const catalog = model => resolveBillingRegime({model})==='known_cloud'
// A full list disables speculation so confirmed names never need eviction.
const maxConfirmedModels = 64

function rememberModel(s) {
  // Only the resolved, unlisted identity can be mistaken for a wire alias.
  if (catalog(s.model)) return
  const name = normalizeModelId(s.model)
  const confirmed = s.confirmedModels ??= []
  if (confirmed.length<maxConfirmedModels && !confirmed.includes(name)) confirmed.push(name)
}

// The first wire name may be an alias even after a hook sample or a
// rollout-supplied limit. Only an unconfirmed, unlisted name can be the
// alias, regardless of which name arrived first.
function pairStartupNames(s,{model:wire,window,autoCompactLimit},prompt=false) {
  const initial = resolvedModel(s.model,s.modelAliases)
  if (s.proxy || !initial || !(s.window || s.reportedAutoCompactLimit || s.rollout?.startup?.model) ||
      sameModel(initial,wire,s.modelAliases) || !sameModel(wire,resolvedModel(wire,s.modelAliases))) return
  // A prompt with its own changed limit selects a separate set of settings.
  // Do not pair those names again just because the host returns to the old one.
  if (sameModel(wire,s.displacedLimits?.model,s.modelAliases) ||
      (prompt && ((window && s.window && window!==s.window) ||
        (autoCompactLimit && s.reportedAutoCompactLimit && autoCompactLimit!==s.reportedAutoCompactLimit)))) return
  const listed = catalog(initial)
  if (listed===catalog(wire) || (prompt && !listed)) return
  const name = normalizeModelId(listed ? wire : initial)
  if (s.confirmedModels?.length>=maxConfirmedModels || s.confirmedModels?.includes(name)) return
  const target = listed ? initial : wire
  if (s.provisionalAlias?.name!==name || s.provisionalAlias.target!==target)
    s.provisionalAlias = {name,target}
  s.provisionalAlias.requested = wire
  // Only limits supplied with the new name can survive a genuine switch.
  if (positive(window)) s.provisionalAlias.window = window
  if (positive(autoCompactLimit)) s.provisionalAlias.autoCompactLimit = autoCompactLimit
}
function confirmAlias(s,requested,target) {
  const confirmedAliases = s.modelAliases
  const resolved = resolvedModel(requested,confirmedAliases)
  // Resolve an echoed alias, but an explicit catalog target can supersede
  // an earlier binding of the same wire name.
  if (!catalog(target)) target = resolvedModel(target,confirmedAliases)
  if (sameModel(resolved,target)) return
  if (!sameModel(s.model,requested) && !sameModel(s.model,target)) {
    // A learned or provisional binding pointed at a different model.
    delete s.modelAliases?.[normalizeModelId(requested)]
    selectModel(s,target)
  }
  const prior = s.displacedLimits
  const key = normalizeModelId(requested)
  const aliases = Object.entries(confirmedAliases ?? {}).filter(([name])=>name!==key)
  if (key!==normalizeModelId(target)) aliases.push([key,target])
  s.modelAliases = Object.fromEntries(aliases.slice(-16))
  s.model = s.ownerModel = target
  if (s.liveSettingsModel) s.liveSettingsModel = target
  if (prior && sameModel(prior.model,target,s.modelAliases)) {
    recordHostSettings(s,{window:s.window ?? prior.window,
      autoCompactLimit:s.reportedAutoCompactLimit ?? prior.autoCompactLimit})
  }
  delete s.displacedLimits
}
function bindModel(s,requested,target) {
  if (!validModel(target)) return
  // Use the bridge to identify the request, then drop it before resolving
  // the response. An upstream echo of an unconfirmed name is a real switch.
  const pending = s.provisionalAlias
  const selected = validModel(requested) && sameModel(s.model,requested,selectionAliases(s))
  delete s.provisionalAlias
  if (selected) confirmAlias(s,requested,target)
  selectOwner(s,target)
  rememberModel(s)
  if (pending && selected && pending.name===normalizeModelId(requested) && !sameModel(pending.target,s.model)) {
    delete s.displacedLimits
    recordHostSettings(s,pending)
  }
}

// Native selection has already checked ownership and any learned aliases.
// Re-resolve the name only when a startup guess could have masked a switch.
function confirmNativeModel(s,model) {
  if (s.provisionalAlias) bindModel(s,model,model)
  else rememberModel(s)
}

export function recordHostSettings(s,{model,window,autoCompactLimit,cost},previousRequestModel) {
  if (!validModel(model)) model = undefined
  // The negative wire delta is valid only for the exact request spelling,
  // even when a different wire name resolves to the same model.
  if (previousRequestModel && model && previousRequestModel!==model) delete s.latestWireHistory
  if (model) {
    pairStartupNames(s,{model,window,autoCompactLimit})
    selectOwner(s,model)
  }
  if (positive(window) || positive(autoCompactLimit)) s.liveSettingsModel = s.model
  if (positive(window)) {
    s.window = window
    delete s.rollout?.window
  }
  const reported = positive(autoCompactLimit) ? autoCompactLimit : undefined
  if (reported || (s.rollout?.limit && s.configuredAutoCompactLimit)) {
    // A newly configured limit displaces a rollout fallback, never a live report.
    updateAutoCompactLimit(s,{reportedAutoCompactLimit:reported})
    delete s.rollout?.limit
  }
  const card = normalizeCost(cost)
  if (card) s.cost = card
  return model
}
function rolloutModel(p) {
  const model = p.model ?? p.info?.model ?? p.model_id ?? p.collaboration_mode?.settings?.model
  if (validModel(model)) return model
}
function collectSettings(result,p) {
  if (typeof p.cwd==='string' && p.cwd) result.cwd = p.cwd
  const model = rolloutModel(p)
  if (model) result.model = model
  const window = p.info?.model_context_window ?? p.model_context_window ?? p.info?.contextWindow ?? p.contextWindow
  const limit = p.info?.model_auto_compact_token_limit ?? p.model_auto_compact_token_limit ??
    p.info?.autoCompactLimit ?? p.autoCompactLimit
  if (positive(window)) result.window = window
  if (positive(limit)) result.autoCompactLimit = limit
}
export function hookSettings(x) {
  const settings = {}
  if (x.token_usage) collectSettings(settings,x.token_usage)
  collectSettings(settings,x)
  return settings
}

const tailBytes = 256*1024
function readBytes(fd,start,end) {
  const buf = Buffer.alloc(end-start)
  for (let n=0;n<buf.length;) {
    const read = fs.readSync(fd,buf,n,buf.length-n,start+n)
    if (!read) throw Error('File changed')
    n += read
  }
  return buf
}

// The startup boundary establishes age, not identity. Revisit its rows on
// the first hook so a matching turn or request can identify current work.
export function fenceRollout(home,x,s) {
  const cursor = s.rollout ??= {}
  cursor.startup = {model:hookSettings(x).model,from:cursor.startup?.from ?? cursor.offset ?? 0}
  if (!x.transcript_path) return
  try {
    const snapshot = openVerifiedRollout(home,x,(fd,size)=>{
      const header = rolloutHeader(readHeader(fd,size,1024**2),x.session_id)
      const start = Math.max(0,size-tailBytes)
      const newline = readBytes(fd,start,size).lastIndexOf(10)
      return {cwd:header.cwd,offset:newline<0 ? 0 : start+newline+1,end:size}
    },'rollout-')
    cursor.offset = snapshot.offset
    cursor.end = snapshot.end
    if (!s.configCwd) return snapshot.cwd
  } catch { /* Missing transcripts cannot block hook settings. */ }
}
// Keep only bounded fingerprints in session state. A turn may have many
// requests, so a shared turn alone is never proof of a repeat.
function identity(value) {
  if ((typeof value==='string' && value) || Number.isSafeInteger(value)) return digest(JSON.stringify(value))
}
function requestIds(...sources) {
  const ids = {}
  for (const x of sources) {
    if (!x) continue
    ids.turn ??= identity(x.turn_id ?? x.turnId)
    ids.request ??= identity(x.request_id ?? x.requestId ?? x.request?.id)
    ids.response ??= identity(x.response_id ?? x.responseId ?? x.response?.id)
  }
  return ids
}

// Parse a verified snapshot without touching session state. Byte offsets
// never depend on how many UTF-8 characters fit in a partial final line.
function readRows(home,x,cursor) {
  const rolloutCursor = cursor?.startup?.from ?? cursor?.offset ?? 0
  const {start,tail,header,size,carry} = openVerifiedRollout(home,x,(fd,size)=>{
    const start = Math.max(0,size-tailBytes-1)
    const tail = readBytes(fd,start,size)
    const header = rolloutHeader(start ? readHeader(fd,size,1024**2) : tail,x.session_id)
    // A burst of unrelated output can move a previously unfinished line
    // entirely outside the new tail. Revisit just that bounded line as well.
    let carry
    if (cursor?.offset && cursor.offset<=start && cursor.offset<cursor.end) {
      const bytes = readBytes(fd,cursor.offset,Math.min(size,cursor.offset+tailBytes))
      const end = bytes.indexOf(10)
      if (end>=0) carry = bytes.subarray(0,end)
    }
    return {start,tail,header,size,carry}
  },'rollout-')
  const rows = []
  function collect(type,p,offset,raw,terminated=true) {
    const tokenCount = p.type==='token_count' || type==='token_count'
    if (!tokenCount && type!=='session_meta' && type!=='turn_context') return
    const source = p.info?.last_token_usage ?? p.last_token_usage ?? p.info ?? p
    const ids = requestIds(p,p.info,source,raw)
    const row = {offset,type,ids,tokenCount}
    collectSettings(row,p)
    if (tokenCount) {
      const usage = usageCounts(source)
      if (Object.values(usage).some(Boolean)) {
        row.usage = usage
        row.details = usageDetails(source)
        const key = [p.info?.total_token_usage ?? offset,usage]
        if (ids.request || ids.response) key.push(ids)
        row.key = digest(JSON.stringify(key))
      }
    }
    if (terminated || !cursor) rows.push(row)
    else if (row.usage?.input_tokens && !ids.request && !ids.response)
      rows.push({ids,offset,usage:row.usage,details:row.details,key:row.key})
  }
  function parse(raw,offset,terminated) {
    let row
    try { row = JSON.parse(raw) } catch { return }
    if (!row?.payload) return
    if (row.type==='session_meta' && row.payload.id!==x.session_id) throw Error('Session mismatch')
    if (offset>=rolloutCursor) collect(row.type,row.payload,offset,row,terminated)
  }
  // The extra byte before the bounded tail can itself be a line break.
  let pos = start ? tail.indexOf(10)+1 : 0
  if (start && !rolloutCursor) collect('session_meta',header,0)
  if (carry) parse(carry,cursor.offset,true)
  if (start && !pos) return {rows,end:size,offset:carry ? cursor.offset+carry.length+1 : rolloutCursor}
  while (pos<tail.length) {
    const end = tail.indexOf(10,pos)
    // A legacy PostModelRequest may finish with a complete, anonymous
    // JSON value at EOF. Preview that count only, using the normal tail
    // fingerprint for deduplication. Its bytes remain unread until LF.
    if (end<0 && cursor && x.hook_event_name!=='PostModelRequest') break
    parse(tail.subarray(pos,end<0 ? tail.length : end),start+pos,end>=0)
    pos = end<0 ? tail.length : end+1
  }
  const complete = tail.lastIndexOf(10)+1
  return {rows,end:size,offset:complete ? start+complete : rolloutCursor}
}
export function readTelemetry(home,x) {
  const result = {}
  for (const row of readRows(home,x).rows) {
    for (const key of ['cwd','model','window','autoCompactLimit']) if (row[key]) result[key] = row[key]
    if (row.usage?.input_tokens) Object.assign(result,{usage:row.usage,key:row.key})
  }
  return result
}

// The first announcement number is also the canonical record key. Only
// the ordered records need JSON storage. Rebuild both indexes on entry.
// LRU order controls eviction, independently of measurement order.
function requestTable(s) {
  const records = new Map(), idAlias = new Map()
  function put(r) {
    if (r.request) idAlias.set(r.request,r.seq)
    if (r.response) idAlias.set(r.response,r.seq)
    records.delete(r.seq)
    records.set(r.seq,r)
    return r
  }
  for (const r of s.records ?? []) put(r)
  const lookup = id => records.get(idAlias.get(id))
  const current = () => s.latest && records.get(s.hookSample?.seq)
  function create(ids) {
    s.nextSeq ??= 0
    return {seq:++s.nextSeq,...ids,input:0,output:0,cacheRead:0,reasoning:0}
  }
  function linkIds({request,response,turn}) {
    if (!request && !response) return
    const a = lookup(request), b = lookup(response)
    const keys = {request:request ?? b?.request,response:response ?? a?.response,
      turn:turn ?? a?.turn ?? b?.turn}
    // Sharing one ID is insufficient when the other ID or turn conflicts.
    for (const r of [a,b]) {
      if (r && Object.keys(keys).some(k=>r[k] && keys[k] && r[k]!==keys[k])) return
    }
    let record = a ?? b ?? create(keys)
    if (a && b && a!==b) {
      // A late pair joins two earlier announcements. Keep the earlier
      // number and combine any partial breakdowns already collected.
      const [first,later] = a.seq<b.seq ? [a,b] : [b,a]
      const overlap = Math.min(first.cacheRead,later.cacheRead)
      if (later.input && (!first.input || later.live)) first.input = later.input
      if (later.live?.includes('output')) first.output = later.output
      else if (!first.live?.includes('output')) first.output = Math.max(first.output,later.output)
      first.cacheRead = Math.max(first.cacheRead,later.cacheRead)
      first.reasoning = Math.max(first.reasoning,later.reasoning)
      first.pendingLimits ??= later.pendingLimits
      if (later.live) first.live = [...new Set([...(first.live ?? []),...later.live])]
      // A response-only report can arrive after a newer request. Once we
      // know its true sequence, restore the newest measured request, not
      // the last record touched in the LRU.
      if (current()===later) {
        let newest = first
        for (const r of records.values()) {
          if (r!==later && r.counted && r.seq>newest.seq) newest = r
        }
        s.hookSample = newest.sample ?? {...s.hookSample,seq:newest.seq}
        setUsage(s,newest)
      }
      if (first.counted && later.counted) {
        for (const key of ['samples','observedRequests']) if (s[key]>1) s[key]--
        s.observedCacheReads = Math.max(0,(s.observedCacheReads || 0)-overlap)
        if (first.sample?.work && later.sample?.work) {
          s.nodes = s.nodes.filter(node=>node.id!==later.sample.work)
          const work = s.nodes.find(node=>node.id===first.sample.work)
          if (work) work.tokens = first.output
        }
        const p = s.policy && !s.frozen && policy(s)
        if (p && s.steps>1) {
          // Only refund a tick from this compaction. The sum stays constant
          // during its freeze, including the step that consumed the last tick.
          if (later.sample?.freezeUntil===s.steps+p.postFoldRemaining) p.postFoldRemaining++
          for (const [key,charge] of Object.entries(later.sample?.rent ?? {}))
            p[key] = Math.max(0,p[key]-charge)
          for (const key of ['intervalSteps','stageCalls']) if (p.est[key]>1) p.est[key]--
        }
        if (s.steps>1) s.steps--
      }
      first.counted ||= later.counted
      records.delete(later.seq)
      record = first
    }
    return put(Object.assign(record,keys))
  }
  function save() {
    const recent = [...records.values()].slice(-64)
    const active = current()
    if (active && !recent.includes(active)) recent[0] = active
    if (recent.length) s.records = recent
  }
  // The count was already published without IDs. Move the hook's aliases
  // onto that same sequence so later corrections still find the sample.
  function identify(r,hook) {
    records.delete(hook.seq)
    r.turn ??= hook.turn
    r.request = hook.request
    r.response = hook.response
    r.pendingLimits ??= hook.pendingLimits
    return put(r)
  }
  return {linkIds,lookup,current,save,identify,anonymous:turn=>put(create({turn}))}
}
function matchesUsage(prior,direct,raw,rollout) {
  // Compare raw optional fields before normalization turns omissions into
  // zeros. Fully specified anonymous direct requests may have equal counts.
  const cache = cached(raw), reason = reasoning(raw)
  return (rollout || cache==null || reason==null) &&
    prior.input_tokens===direct.input_tokens && prior.output_tokens===direct.output_tokens &&
    (cache==null || prior.cached_input_tokens===cache) &&
    (reason==null || prior.reasoning_output_tokens===reason)
}

// Each field has one cumulative value. Live output replaces a fallback,
// whereas cache and reasoning can only grow. Remember which optional fields
// were actually supplied so an explicit live zero beats a later fallback.
function mergeUsage(r,usage,raw) {
  // Even the final LF of a rollout row can arrive after a live correction.
  if (usage.input_tokens && (raw || !r.live)) r.input = usage.input_tokens
  const fields = raw ? usageDetails(raw) :
    {output:usage.output_tokens,cacheRead:usage.cached_input_tokens,reasoning:usage.reasoning_output_tokens}
  if (raw) r.live ??= []
  for (const [name,value] of Object.entries(fields)) {
    if (value==null) continue
    if (!raw && r.live && usage.input_tokens && usage.input_tokens!==r.input &&
        (name==='output' || r[name])) continue
    if (raw) {
      if (!r.live.includes(name)) r.live.push(name)
      r[name] = name==='output' ? count(value) : Math.max(r[name],count(value))
    } else if (!r.live?.includes(name) || (name!=='output' && r[name]>0)) {
      r[name] = Math.max(r[name],count(value))
    }
  }
}
function publishSample(s,r,metadata) {
  if (r.seq<s.hookSample?.seq) return false
  const fresh = !s.latest || s.hookSample?.seq!==r.seq
  if (fresh) {
    r.counted = true
    s.samples = (s.samples || 0)+1
    s.observedRequests = (s.observedRequests || 0)+1
    s.hookSample = {seq:r.seq,sequence:s.hookPrompt?.sequence ?? 0,model:identity(s.model)}
  }
  Object.assign(s.hookSample,metadata)
  r.sample = s.hookSample
  const replaced = fresh ? 0 : s.usage.cached_input_tokens
  s.observedCacheReads = Math.max(0,(s.observedCacheReads || 0)-replaced)+r.cacheRead
  setUsage(s,r)
  delete s.latestWireTokens
  delete s.latestWireHistory
  return fresh
}
function setUsage(s,r) {
  s.usage = {input_tokens:r.input,cached_input_tokens:r.cacheRead,
    output_tokens:r.output,reasoning_output_tokens:r.reasoning}
  s.latest = r.input
}

// A declaration can supply limits without identifying a measurement. Only
// link a new ID to an anonymous live sample when the reported fields agree.
function matchesLive(active,row) {
  if (!active.live || active.input!==row.usage?.input_tokens) return false
  const fields = row.details
  return active.live.every(key=>fields[key]==null || count(fields[key])===active[key])
}

function delayedSource(s,row,ctx,context) {
  const {active,prior,hook} = ctx
  if (!ctx.sameTurn || row.type==='session_meta' || row.offset<ctx.promptStart) return
  const record = row.record ?? context?.record
  const known = row.record===active
  if (record && record!==active && (active.request || active.response || (ctx.direct && record===hook))) return
  const measured = matchesLive(active,row)
  if (!known && row.usage && !measured) return

  const model = row.model ?? context?.model
  const turn = row.ids.turn ?? context?.ids.turn ?? record?.turn
  // Identical unscoped counts can represent successive requests. A
  // declaration consumed in an earlier read can still identify its limits.
  if (!model) {
    if ((measured && (record || turn)) || (record && record.seq===prior.declaration)) return 'prior'
    return
  }
  // Naming the same owner is independent of which hook supplied the name.
  // Changing it still requires an unresolved sample and positive scope.
  if (prior.unnamed && (known || (!ctx.namedPrompt && turn && turn===(active.turn ?? ctx.promptTurn)))) {
    row.model = model
    return 'correction'
  }
  if (prior.model===identity(s.model) && sameModel(model,s.model,s.modelAliases)) return 'prior'
  if (known || measured) return 'ignore'
}

// Classify usage by request. A delayed count can still supply model limits.
function classify(s,row,ctx,context) {
  const {turn,active,hook,direct,prior,sequence,prompt,settingsOnly} = ctx
  const {ids,record,usage,offset} = row
  const exact = record && record===hook
  const previous = record && record===active
  const otherTurn = turn && ids.turn && turn!==ids.turn
  const nextPrompt = sequence>(prior?.sequence ?? 0)
  if (record && record.seq<prior?.seq) return 'ignore'
  const delayed = !otherTurn && delayedSource(s,row,ctx,context)
  if (delayed) return delayed
  if (previous && !settingsOnly && (!exact || !direct) &&
      (usage || (direct && !otherTurn && (row.window || row.autoCompactLimit)))) return 'prior'
  const earlierBytes = active?.live && offset<prior.end
  if (otherTurn) {
    // Without a prompt boundary the next request's breakdown may be on
    // disk before its hook. Leave it available for that hook.
    if (!earlierBytes && !ctx.promptTurn && active?.live && !direct && record) return 'defer'
    return 'ignore'
  }
  if (row.offset<ctx.fence && !exact && !(turn && ids.turn===turn)) return 'ignore'
  if (nextPrompt && !turn && ids.turn && ids.turn===active?.turn) return 'ignore'
  if (settingsOnly || !usage) return 'settings'
  if (direct && exact) return 'match'
  if (earlierBytes) return 'ignore'
  // A first transcript has no byte boundary dating another turn's usage.
  if (exact && !direct && active?.live && prior.end==null && !nextPrompt &&
      active.turn && ids.turn && active.turn!==ids.turn) {
    ctx.stale = true
    return 'defer'
  }
  if (direct && (!hook || hook!==active)) {
    if (record && hook) return 'ignore'
    if (usage.input_tokens===direct.input_tokens) return 'fallback'
    // A live correction can disagree with the count without invalidating
    // the model declared for this turn. Never merge the mismatched totals.
    return row.model && turn && turn===ids.turn ? 'settings' : 'ignore'
  }
  if (active?.live) {
    if (nextPrompt) {
      if (offset<ctx.promptStart) return 'ignore'
      // A prompt can arrive without either ID. Leave the complete named
      // count for the request which can identify it, including its usage.
      if (prompt && !exact && !(turn && turn===ids.turn))
        return row.model && (record || prior.end!=null) ? 'defer' : 'ignore'
    } else if (!exact) return record ? 'defer' : 'ignore'
  }
  if (record && hook && !exact) return 'ignore'
  return exact ? 'match' : 'sample'
}

function applyRow(s,row,ctx,live) {
  const cursor = s.rollout
  const confirmed = (row.ids.turn && row.ids.turn===ctx.turn) ||
    (row.record && (row.record===ctx.hook || row.record===ctx.active))
  if (conflicts(s,s.ownerModel,row.model)) {
    // SessionStart can describe the preceding turn. Only positive current
    // evidence can supersede that initial selection. In an unscoped log an
    // explicit turn_context with its own limits can announce a new model.
    const startup = confirmed && sameModel(cursor.startup?.model,s.ownerModel,s.modelAliases)
    const unscoped = !ctx.turn && !row.ids.turn && !ctx.sequence && !cursor.startup &&
      !sameModel(row.model,s.displacedLimits?.model,s.modelAliases) &&
      row.type==='turn_context' && (row.window || row.autoCompactLimit)
    if (live.model || ctx.settingsOnly || !(startup || unscoped)) return false
    if (startup && !ctx.direct && row.type==='turn_context') pairStartupNames(s,row,true)
    selectOwner(s,row.model)
  } else if (row.model && !s.ownerModel) {
    selectModel(s,row.model)
  }
  // The prompt retains named declarations until confirmation. A speculative
  // alias is not evidence that the current owner shares those limits.
  if (s.provisionalAlias && row.model && s.hookPrompt?.pendingModel &&
      !sameModel(row.model,s.model,s.modelAliases)) return true
  // Model-less settings can still accompany a confirmed wire request.
  const pending = confirmed && !ctx.settingsOnly && s.provisionalAlias
  const selected = pending && (!row.model || sameModel(row.model,pending.requested,s.modelAliases))
  // A current row may tighten a live ceiling, but cannot convert it back
  // to a fallback that the next unrelated row could raise.
  const continued = row.offset===cursor.offset && row.offset<cursor.end
  const tighten = confirmed || (row.tokenCount && ctx.direct && ctx.promptTurn && ctx.turn===ctx.promptTurn &&
      (!row.record || row.record.turn===ctx.turn) && row.offset>=ctx.promptStart) ||
    (continued && row.model && sameModel(row.model,s.model,s.modelAliases)) ||
    (cursor.startup?.from!=null && !ctx.fence && row.offset>0)
  if (row.window && !live.window) {
    if (selected) pending.window ??= row.window
    if (!s.window || cursor.window) {
      s.window = row.window
      cursor.window = true
    } else if (tighten) s.window = Math.min(s.window,row.window)
  }
  if (row.autoCompactLimit && !live.autoCompactLimit && !s.configuredAutoCompactLimit) {
    if (selected) pending.autoCompactLimit ??= row.autoCompactLimit
    if (!s.reportedAutoCompactLimit || cursor.limit) {
      updateAutoCompactLimit(s,{reportedAutoCompactLimit:row.autoCompactLimit})
      cursor.limit = true
    } else if (tighten && row.autoCompactLimit<s.reportedAutoCompactLimit) {
      updateAutoCompactLimit(s,{reportedAutoCompactLimit:row.autoCompactLimit})
    }
  }
  return true
}

function hookRows(home,x,s,table,ids,ctx) {
  if (!x.transcript_path) return []
  let snapshot
  try { snapshot = readRows(home,x,s.rollout ?? {}) }
  catch { return [] } // Unavailable telemetry cannot block a tool.
  const cursor = s.rollout ??= {}
  ctx.fence = cursor.startup?.from!=null ? cursor.offset ?? 0 : 0
  ctx.end = snapshot.end
  // Link the whole verified snapshot first. A bridge in a later row may
  // explain a partial breakdown at the start of this same read.
  const {rows} = snapshot
  for (const row of rows) {
    const {ids} = row
    if ((ids.request || ids.response) && !table.linkIds(ids)) row.invalid = true
  }
  ctx.hook = table.lookup(ids.request ?? ids.response)
  ctx.active = table.current()
  ctx.prior = s.hookSample
  let offset = snapshot.offset
  const accepted = []
  const {active,prior,sequence,turn} = ctx
  const activeTurn = active?.turn ?? turn
  ctx.sameTurn = active?.live && !ctx.settingsOnly && (!turn || turn===activeTurn) &&
    (prior.sequence===sequence || (turn && turn===active.turn))
  // A previous turn can still be active on the first report of this one.
  // Later readers may instead be collecting the preceding request's limits.
  const scope = ctx.sameTurn ? {turn:activeTurn} : {turn,seq:ctx.hook?.seq}
  const saved = cursor.declaration
  let declaration
  // A prompt can read this turn's declaration, or follow a completed turn.
  if (saved && (saved.sequence===sequence || !saved.ids.turn || saved.ids.turn===turn))
    declaration = {...saved,record:table.lookup(saved.ids.request ?? saved.ids.response)}
  for (const row of rows) {
    row.record = table.lookup(row.ids.request ?? row.ids.response)
    if (row.type==='turn_context') declaration = row
    if (row.invalid) continue
    const context = row.tokenCount && declaration && compatibleScope(rowScope(declaration),rowScope(row))
      ? declaration : undefined
    if (context && (context.invalid || !compatibleScope(rowScope(context),scope))) continue
    // Inherit only the limits' owner. An unscoped repeat of the displaced
    // startup model cannot claim the current turn's own settings.
    if (context && !row.model && (context.record || ctx.direct || !row.ids.turn ||
        !sameModel(context.model,s.displacedLimits?.model,s.modelAliases))) row.limitModel = context.model
    if (row.tokenCount && !row.model && ctx.direct && declaration?.record && !context &&
        !(row.record && row.record===ctx.hook)) {
      // A turn alone cannot resolve conflicting request IDs.
      delete row.window
      delete row.autoCompactLimit
    }
    row.source = classify(s,row,ctx,context)
    const delayed = row.source==='correction' || row.source==='prior'
    if (delayed && row.record && row.record!==active) {
      if (row.usage) {
        if (ctx.hook===row.record) ctx.hook = active
        row.record = table.identify(active,row.record)
      } else if (row.type==='turn_context') prior.declaration = row.record.seq
    }
    // A count may omit the request ID supplied by the preceding context.
    // Only its limits inherit that scope. Never link usage by turn alone.
    if (ctx.sameTurn && row.tokenCount && !row.record && (row.window || row.autoCompactLimit) &&
        (!row.model || row.source==='ignore') && row.offset>=ctx.promptStart &&
        (!row.ids.turn || row.ids.turn===activeTurn)) {
      const record = context?.record ?? active
      const source = record===active || record.seq===prior.declaration ? 'prior' : 'settings'
      accepted.push({...row,source,record,usage:undefined})
      delete row.window
      delete row.autoCompactLimit
    }
    if (row.source!=='defer' && row.source!=='ignore') accepted.push(row)
    if (row.source==='defer') offset = Math.min(offset,row.offset)
    if (row.source==='ignore' && row.record && row.record===ctx.hook && !ctx.direct) ctx.stale = true
  }
  // Save the declaration at the committed cursor, including rejected models.
  // A deferred row can leave later declarations in the unread suffix.
  const last = rows.findLast(r=>r.type==='turn_context' && r.offset<offset)
  if (last) ctx.declaration = {ids:last.ids,model:last.model,invalid:last.invalid,sequence}
  ctx.offset = offset
  return accepted
}

function applyMeasurements(s,x,table,ctx,rows,rollout) {
  const {hook,active,sequence,direct,prior,post,turn} = ctx
  const samePrompt = prior?.sequence===sequence
  let sample
  for (const row of rows) {
    const {record,usage,source} = row
    if (!usage || source==='settings') continue
    if (source==='prior' || source==='correction') {
      // The next request may be the first reader of a late breakdown.
      // It belongs to the preceding request, even across a prompt boundary.
      mergeUsage(active,usage)
      if (!samePrompt || direct) active.input = s.latest
      // A switch retired the previous owner's counters. Still correct its
      // record, without charging the incoming model for the old breakdown.
      if (s.observedRequests) publishSample(s,active)
      continue
    }
    if (direct) continue
    if (!record && (row.key===s.tailKey || !usage.input_tokens)) continue
    const r = record ?? table.anonymous(row.ids.turn)
    mergeUsage(r,usage)
    if (!r.input || (sample && r.seq<sample.seq)) continue
    sample = r
    s.tailKey = row.key
  }
  if (direct) {
    const anonymous = !active?.request && !active?.response
    const fallback = rollout?.source==='fallback' && rows.includes(rollout) &&
      matchesUsage(rollout.usage,direct,x.token_usage,true) ? rollout : undefined
    // A prompt or tool may already have published the rollout. Missing IDs
    // on either side allow the usage fallback, conflicting IDs never do.
    const repeat = active && samePrompt && !rollout && prior.model===identity(s.model) &&
      (!active.turn || !turn || active.turn===turn) &&
      (active.live ? !hook && post && prior.post && (anonymous || rows.some(r=>r.source==='correction'))
        : anonymous || !hook) &&
      matchesUsage(s.usage,direct,x.token_usage,!active.live)
    // A prompt can announce the first request's ID before its anonymous
    // direct report. Reuse that unmeasured record, never an earlier sample.
    const announced = !samePrompt && (table.lookup(s.hookPrompt?.request) ??
      rows.findLast(r=>r.type==='turn_context' && r.source==='settings' && r.record)?.record)
    const pending = announced && !announced.input && announced.seq>(prior?.seq ?? 0) &&
      (!turn || !announced.turn || turn===announced.turn) ? announced : undefined
    if (repeat) sample = hook ? table.identify(active,hook) : active
    else sample = hook ?? fallback?.record ?? pending ?? table.anonymous(turn)
    mergeUsage(sample,direct,x.token_usage)
    for (const row of rows) {
      if (row.source==='match' || (row===fallback && !hook)) {
        mergeUsage(sample,row.usage)
        s.tailKey = row.key
      }
    }
  }
  if (!sample) return false
  return publishSample(s,sample,{post,end:sample===active ? prior.end ?? ctx.end : ctx.end})
}

// Only compare the IDs present on both sides. A matching turn cannot
// override two different requests on that turn.
const compatibleScope = (a,b)=>(!a.turn || !b.turn || a.turn===b.turn) && (!a.seq || !b.seq || a.seq===b.seq)
const rowScope = row=>({turn:row.ids.turn,seq:row.record?.seq})

// A declaration can repeat just the name, or supply the two limits
// separately. Only combine fields from compatible models and requests.
function mergeDeclaration(s,previous,row) {
  const scope = rowScope(row)
  const saved = previous && compatibleScope(previous,scope) &&
    (!previous.model || !row.model || sameModel(previous.model,row.model,s.modelAliases)) ? previous : {}
  return {model:row.model ?? saved.model,turn:scope.turn ?? saved.turn ?? s.hookPrompt?.turn,
    seq:scope.seq ?? saved.seq,window:row.window ?? saved.window,
    autoCompactLimit:row.autoCompactLimit ?? saved.autoCompactLimit}
}

// Usage precedence and model ownership are independent. Even when the live
// hook owns the numbers, the matching count may be the only named report.
function nativeReport(s,ctx,rows,live) {
  if (ctx.settingsOnly || ctx.stale) return {}
  const {prior,sequence,post,direct,promptStart} = ctx
  const fresh = r=>r.offset>=promptStart &&
    (r.record ? r.record.seq>(prior?.seq ?? 0) : !r.key || r.key!==s.tailKey)
  const rollout = rows.findLast(r=>(r.source==='sample' || r.source==='match' || r.source==='fallback') &&
    (r.usage.input_tokens || direct) && fresh(r))
  const request = ctx.hook ?? rollout?.record
  const turn = ctx.turn ?? request?.turn ?? rollout?.ids.turn
  const measured = model=>(post && direct) || (rollout && (!rollout.model || sameModel(rollout.model,model,s.modelAliases)))
  const first = sequence>(prior?.sequence ?? 0)
  // A count can identify a declaration, but its IDs cannot establish its
  // own freshness when the first transcript appears on an unnamed prompt.
  const boundary = first && (prior!=null || promptStart>0)
  // Without a new identified report, an anonymous reader cannot claim
  // settings scoped to a different request on the same turn.
  const active = ctx.sameTurn && ctx.active
  const scope = {turn,seq:request?.seq ?? (active?.request || active?.response ? active.seq : undefined)}
  const agrees = (a,b)=>sameModel(a,b,s.modelAliases)
  const current = r=>r.model && fresh(r) && compatibleScope(rowScope(r),scope)
  const declares = r=>r.source==='settings' && r.type!=='session_meta' && current(r)

  // A prompt or tool may consume the declaration before a measurement.
  // Remember its own scope, even when the reading hook has neither ID.
  if (!rollout && !(post && direct)) {
    if (first) for (const row of rows) {
      if (declares(row) && (!live.model || agrees(row.model,live.model)))
        s.hookPrompt.pendingModel = mergeDeclaration(s,s.hookPrompt.pendingModel,row)
    }
    return {request,scope,measured}
  }

  // Only confirmed aliases can transfer a declaration's limits. Missing
  // IDs can be filled in by a matching name, conflicting IDs never can.
  const matches = (model,claim)=>{
    if (!compatibleScope(claim,scope) || !measured(model)) return false
    if (live.model) return agrees(live.model,model)
    if (s.provisionalAlias && agrees(s.provisionalAlias.requested,model)) return true
    return (claim.seq && claim.seq===scope.seq) || (claim.turn && claim.turn===turn) ||
      (boundary && !claim.seq && !claim.turn)
  }
  // Live model > matching inline model > declaration. Two contradictory
  // rows without a matching request cannot identify the new owner.
  const declaration = rows.findLast(declares)
  const inline = rows.findLast(r=>['sample','match','fallback'].includes(r.source) && current(r))
  const consistent = !inline || !declaration || agrees(inline.model,declaration.model)
  const exact = inline?.record && inline.record===ctx.hook
  const sameTurn = ctx.turn && inline?.ids.turn===ctx.turn
  if (inline && (exact || (consistent && (sameTurn || boundary)))) live.model ??= inline.model
  else if (declaration && consistent && (boundary || ctx.hook || ctx.turn || live.model) &&
      matches(declaration.model,rowScope(declaration))) live.model ??= declaration.model
  const pending = s.hookPrompt?.pendingModel
  if (pending && matches(pending.model,pending)) {
    live.model ??= pending.model
    rows.unshift({...pending,ids:{turn:pending.turn},record:request,source:'settings'})
  }
  delete s.hookPrompt?.pendingModel
  return {rollout,request,scope,measured}
}

export function hookUsage(home,x,s,{settingsOnly=false,adoptModel}={}) {
  const post = x.hook_event_name==='PostModelRequest'
  const prompt = x.hook_event_name==='UserPromptSubmit'
  const direct = !settingsOnly && normalizeUsage(x.token_usage)
  const ids = requestIds(x,x.token_usage)
  const settings = hookSettings(x)
  const table = requestTable(s)
  const hook = table.linkIds(ids)
  const prior = s.hookSample
  if (prompt) {
    s.hookPrompt = {sequence:(s.hookPrompt?.sequence || 0)+1,turn:ids.turn,named:!!settings.model,
      request:ids.request ?? ids.response}
    delete s.ownerTurn
  }
  const sequence = s.hookPrompt?.sequence ?? 0
  const active = table.current()
  const invalid = (ids.request || ids.response) && !hook
  const older = r => r && (r.seq<s.hookSample?.seq || (r.input && (!s.latest || sequence>s.hookSample?.sequence)))
  // A new ID can announce the next turn before its first usage report.
  const awaitingModel = post && !settingsOnly && !direct && !settings.model && hook?.seq>(prior?.seq ?? 0)
  const announcement = awaitingModel || (settings.model && (!hook || hook.seq>(prior?.seq ?? 0)))
  const measuredTurn = prior?.sequence===sequence ? active?.turn : undefined
  const turn = (direct || announcement ? ids.turn : s.ownerTurn ?? measuredTurn) ??
    s.hookPrompt?.turn ?? ids.turn
  const ctx = {active,hook,prior,direct,prompt,post,turn,sequence,settingsOnly,
    promptStart:s.hookPrompt?.start ?? 0,promptTurn:s.hookPrompt?.turn,namedPrompt:s.hookPrompt?.named,
    stale:ids.turn && turn && ids.turn!==turn}
  // A bridge in this very read can reveal that a response-only retry
  // belongs to an earlier announcement. Order the linked record before
  // committing settings, advancing the cursor or touching the controller.
  const rows = invalid || (direct && older(hook)) ? [] : hookRows(home,x,s,table,ids,ctx)
  ctx.stale ||= older(ctx.hook)
  if (invalid || (direct && ctx.stale)) {
    table.save()
    return false
  }
  // A split first row of the new prompt begins before physical EOF.
  if (prompt) s.hookPrompt.start = ctx.offset ?? s.rollout?.offset
  applyHostConfig(home,s,x.cwd ?? (!s.configCwd && rows.find(row=>row.cwd)?.cwd))
  const live = ctx.stale ? {} : settings
  const {rollout,request,scope,measured} = nativeReport(s,ctx,rows,live)
  // Hold only the new request's limits until its model is known. A tool
  // may advance the cursor before the named report, which may have no path.
  if (request?.pendingLimits && !ctx.stale && (live.model || direct || rollout)) {
    live.model ??= request.pendingLimits.model
    rows.unshift({...request.pendingLimits,ids:rollout?.ids ?? ids,record:request,source:'settings'})
    delete request.pendingLimits
  }
  // Resolve the preceding measurement only after giving the reading hook
  // and its own rollout first choice of model.
  const priorModel = s.model
  const correction = !ctx.stale && rows.findLast(r=>r.source==='correction')
  const unnamed = post && direct && !live.model
  if (correction) live.model ??= correction.model
  if (live.model) {
    if (prompt) pairStartupNames(s,live,true)
    if (!settingsOnly) {
      selectOwner(s,live.model)
      const corrected = correction && sameModel(correction.model,live.model,s.modelAliases)
      if (corrected || measured(live.model)) confirmNativeModel(s,live.model)
      if (corrected || (ctx.prior?.unnamed && ctx.active && request===ctx.active && ctx.prior.sequence===sequence)) {
        delete ctx.prior.unnamed
        ctx.prior.model = identity(s.model)
        // A switch retired the old owner's history, including this sample.
        // Transfer only its own charge, without taking another policy step.
        s.observedRequests ??= 1
        s.observedCacheReads ??= ctx.active.cacheRead
      }
    } else if (!sameModel(s.model,live.model,selectionAliases(s))) adoptModel?.(s,live.model)
  }
  if ((live.model || direct) && turn) s.ownerTurn = turn
  const accepted = rows.filter(row=>{
    if (scope && row.source==='settings' && !compatibleScope(rowScope(row),scope)) return false
    if (conflicts(s,s.model,row.limitModel)) return !!row.usage
    if (awaitingModel && !rollout && !live.model && !ctx.stale && row.source==='settings' && (!row.record || row.record===ctx.hook) &&
        (row.window || row.autoCompactLimit)) {
      ctx.hook.pendingLimits = mergeDeclaration(s,ctx.hook.pendingLimits,row)
      return false
    }
    if (row.source==='prior' && !ctx.sameTurn && ctx.prior.sequence!==sequence) return true
    if (row.source==='prior' && direct) {
      // A late breakdown stays on the prior request. Its limits belong to
      // the corrected model, or the owner at measurement time.
      if (!(row.window || row.autoCompactLimit) || (turn && ctx.active.turn && turn!==ctx.active.turn)) return true
      if (!correction && ctx.prior.model!==identity(priorModel)) return true
      if (!conflicts(s,correction?.model ?? priorModel,s.model)) applyRow(s,row,ctx,live)
      return true
    }
    return applyRow(s,row,ctx,live)
  })
  // A turn_context declares a name. Only measured native usage can settle
  // a provisional alias without waiting for the proxy's upstream response.
  const requested = s.provisionalAlias?.requested ?? s.model
  if (!live.model && requested && measured?.(requested)) confirmNativeModel(s,requested)
  if (ctx.end!==undefined) {
    const cursor = s.rollout
    Object.assign(cursor,{offset:ctx.offset,end:ctx.end})
    if (ctx.declaration) cursor.declaration = ctx.declaration
    // EOF at a prompt is not proof that an unscoped row belongs to this turn.
    const selected = accepted.some(row=>(row.model || row.usage) &&
      (row.ids.turn || (row.record && row.record===ctx.hook) || (!sequence && ctx.offset===ctx.end)))
    if (cursor.startup?.model && !live.model && !direct && !selected)
      cursor.startup = {model:cursor.startup.model}
    else delete cursor.startup
  } else if (live.model || direct) delete s.rollout?.startup?.model
  recordHostSettings(s,{window:live.window,autoCompactLimit:live.autoCompactLimit,
    cost:ctx.stale ? undefined : s.proxy?.zeroRequestCost ?? x.cost})
  const fresh = !settingsOnly && applyMeasurements(s,x,table,ctx,accepted,rollout)
  if (fresh && unnamed) s.hookSample.unnamed = true
  // A changed billing regime alone won't trigger the hook's pressure check.
  if (correction && !fresh && !s.frozen && s.policy && s.policy.cfg.model!==s.model) policy(s)
  table.save()
  return fresh
}

export function recordUsage(s,usage,model,window,autoCompactLimit,cost,resolvedFrom,source) {
  const table = requestTable(s)
  const ids = requestIds(source,usage)
  const r = table.linkIds(ids)
  if (((ids.request || ids.response) && !r) || r?.seq<s.hookSample?.seq) {
    table.save()
    return false
  }
  bindModel(s,resolvedFrom,model)
  if (model || usage) delete s.rollout?.startup?.model
  recordHostSettings(s,{window,autoCompactLimit,cost})
  if (usage) {
    const sample = r ?? table.anonymous(ids.turn)
    mergeUsage(sample,usage,usage)
    publishSample(s,sample,{post:false})
  }
  table.save()
  return true
}
