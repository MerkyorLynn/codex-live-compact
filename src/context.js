import { runInNewContext } from 'node:vm'
import { vault, state, withAclChecks, peekState, peekStats, session, targetId } from './shadow.js'
import { boundary, slice } from './json-spans.js'
import { lifecycle } from './diagnostics.js'
import { feedback, policy, sessionSettings } from './session-policy.js'
import { resolvePreset } from './penro-presets.js'
import { clearProjection, proxyActive, replaceRanges } from './projection.js'
import { directoryText } from './bridge.js'

const changeKeys = new Set(['start_id','end_id','start','end','text','correction','override'])
const readKeys = ['queries','query','target','regex','index','offset','column','limit']
const editKeys = ['changes','ranges','source',...changeKeys,'summary','constraints','decisions','files','evidence','failures','next']
const toolKeys = new Set(['action',...editKeys,...readKeys,'preset','freeze'])
// Only guidance built from known field names and actions is safe to return over MCP.
export class ToolArgumentError extends TypeError {}
const record = value => value!==null && typeof value==='object' && !Array.isArray(value)
function own(object,key) {
  const field = Object.getOwnPropertyDescriptor(object,key)
  return field?.get ? field.get.call(object) : field?.value
}
function snapshot(object,keys) {
  if (!record(object) || Object.keys(object).some(k=>!keys.has(k))) throw Error('Invalid live_compact_context arguments')
  const copy = {}
  for (const key of keys) if (Object.hasOwn(object,key)) copy[key] = own(object,key)
  return Object.freeze(copy)
}
// Validation, authorization and the archive must see the same own fields,
// even when a caller reuses an object with accessors in several ranges.
export function snapshotChangeInputs(changes) {
  if (changes==null) return changes
  if (!Array.isArray(changes) || changes.length>64) throw Error('Provide 1–64 ranges')
  const seen = new Map()
  return Object.freeze(Array.from({length:changes.length},(_,i)=>{
    const change = own(changes,i)
    if (!seen.has(change)) seen.set(change,snapshot(change,changeKeys))
    return seen.get(change)
  }))
}
function snapshotArguments(input) {
  const args = snapshot(input,toolKeys)
  const {action} = args
  if (action==='fold' || action==='replace') {
    const changes = args.changes ?? args.ranges
    const field = readKeys.find(key=>Object.hasOwn(args,key))
    if (field) throw new ToolArgumentError(field==='queries' && changes==null
      ? 'Action "'+action+'" requires "changes". Omit "queries" and pass changes=[{start_id,text}].'
      : 'Omit "'+field+'" when action is "'+action+'". Pass only changes.')
    if (Object.hasOwn(args,'changes') && Object.hasOwn(args,'ranges')) throw new ToolArgumentError('Use changes or ranges, never both.')
    return {...args,changes:snapshotChangeInputs(changes)}
  }
  const read = action==='read' || action==='find'
  const fields = read ? editKeys : ['changes','ranges']
  const field = fields.find(key=>Object.hasOwn(args,key))
  if (field) throw new ToolArgumentError(read ? 'Omit "'+field+'" when action is "'+action+'".'
    : 'Omit "'+field+'" outside fold or replace.')
  if (Object.hasOwn(args,'queries')) throw new ToolArgumentError('Use a single query with find.')
  return args
}

function lineage(home,id) {
  const ids = []
  while (id && !ids.includes(id) && ids.length < 16) {
    ids.push(session(id))
    id = state(home,id).parent
  }
  return ids.map(sid => vault(home,sid))
}
function int(v, fallback, min=1) {
  if (v === undefined) return fallback
  if (!Number.isSafeInteger(v) || v < min) throw Error('Invalid range')
  return v
}
function matcher(query,regex) {
  if (query === undefined) return
  if (typeof query !== 'string' || !query.length || query.length > 512) throw Error('Invalid query')
  const match = /^\/(.*)\/([imu]*)$/.exec(query)
  if (match || regex) return new RegExp(match ? match[1] : query, match ? match[2] : 'u')
  return query
}
// A regex is data only. Bound its execution even for pathological patterns.
function matching(rows, pattern, limit, deadline) {
  const timeout = Math.min(500, deadline - Date.now())
  if (timeout < 1) throw Error('Search timed out')
  if (pattern instanceof RegExp) {
    return runInNewContext(`
      const found = []
      for (let i=0; i<rows.length && found.length < limit; i++) {
        const pos = rows[i].search(pattern)
        if (pos >= 0) found.push([i,pos])
      }
      found`, { rows,pattern,limit }, { timeout })
  }
  const found = []
  for (let i=0;i<rows.length && found.length<limit;i++) {
    const pos = pattern ? rows[i].indexOf(pattern) : 0
    if (pos >= 0) found.push([i,pos])
  }
  return found
}
function recall(home,id,targets) {
  state(home,id,s => {
    s.hits = (s.hits || 0) + 1
    if (!s.frozen && !s.disabled) feedback(s,targets)
  })
}
export function context(home, id, args) {
  return withAclChecks(()=>runContext(home,id,snapshotArguments(args)))
}
function runContext(home,id,args) {
  session(id)
  const { action, target, query } = args
  if (action==='disable' || action==='enable') {
    const disabled = action==='disable'
    let obsolete
    state(home,id,s=>{
      if (!!s.disabled===disabled) return
      s.disabled = disabled
      if (!disabled) return
      // Keep durable archives and edits, invalidate the current editable view.
      obsolete = clearProjection(s)
      delete s.pending
      delete s.pendingCheckpoint
      delete s.pendingMcpTargets
    })
    if (obsolete) vault(home,id).discardSnapshot(obsolete)
    return {disabled}
  }
  if (action==='stats' || action==='map') {
    const s = peekState(home,id)
    const active = !s.disabled && proxyActive(s)
    const {preset,ceiling} = sessionSettings(s)
    return {...peekStats(home,id,s),lifecycle:lifecycle(home,id),preset,frozen:!!s.frozen,
      mode:s.disabled?'disabled':active?'projection-proxy':'append-only-hook',groups:active?s.proxy.nodes:[],
      replacements:s.replacements || 0,replacementCalls:s.replacementCalls || 0,usage:s.usage,model:s.model,window:s.window,
      usableWindow:ceiling,autoCompactLimit:s.autoCompactLimit,regime:s.policy?.cfg?.regime,
      strikes:s.strikes || 0,brakingMargin:s.brakingMargin}
  }
  if (action!=='read' && action!=='find' && state(home,id).disabled)
    throw Error('Session disabled. Use enable first.')
  if (action==='freeze') {
    if (typeof args.freeze!=='boolean') throw Error('Provide freeze true or false')
    return {frozen:state(home,id,s=>{s.frozen=args.freeze}).frozen}
  }
  if (action==='preset') {
    if (typeof args.preset!=='string') throw Error('Provide preset')
    const preset = resolvePreset(args.preset)
    state(home,id,s=>{
      if (sessionSettings(s).preset===preset) return
      s.preset = preset
      if (s.proxy) delete s.proxy.authorization
      if (s.policy) policy(s)
      for (const k of ['trials','files','recalled','intervals','strikes','outstanding']) delete s[k]
    })
    return {preset}
  }
  const stores = lineage(home,id)
  const list = () => stores.flatMap(v => v.list().map(m => ({ v,m })))
  const edit = action==='fold' || action==='replace'
  if (edit && proxyActive(state(home,id))) {
    let result, error
    state(home,id,s=>{
      if (!proxyActive(s)) throw Error('Proxy disconnected')
      try { result = replaceRanges(home,id,s,args) }
      catch (e) {
        if (!s.frozen) {
          s.strikes = (s.strikes || 0)+1
          // A rejected attempt cannot also count as ignoring the notice.
          // This marker tracks strikes only. It never grants an edit.
          delete s.outstanding
        }
        error = e
      }
    })
    if (error) throw error
    const {previousSnapshot,...receipt} = result
    stores[0].discardSnapshot(previousSnapshot)
    return receipt
  }
  if (edit || action==='checkpoint') {
    if (!edit && target) return context(home,id,{...args,action:'read'})
    const fallback = {mode:'append-only-hook',appliedToHistory:false,
      message:'Active history replacement requires codex-live-compact proxy with a custom API provider.'}
    const summary = args.summary || args.text || args.changes?.map(c=>c.text).filter(Boolean).join('\n')
    if (edit && !summary) return {...fallback,checkpointSaved:false}
    if (typeof summary !== 'string' || !summary.trim() || summary.length > 32000) throw Error('Provide a stage summary')
    const refs = list().map(({m}) => m.target)
    const key = targetId('fold')
    const body = JSON.stringify({ summary, constraints:args.constraints, decisions:args.decisions, files:args.files, evidence:args.evidence,
      failures:args.failures, next:args.next }, null, 2) + '\n' + directoryText(refs)
    stores[0].put(key,body,{ title:summary.slice(0,100) })
    state(home,id,s => { s.folds = (s.folds || 0)+1; s.checkpoint = key })
    return {target:key,index:'fold:index',references:refs.length,checkpointSaved:true,appliedToHistory:false,...(edit && fallback)}
  }
  const pattern = matcher(query,args.regex)
  const offset = int(args.offset,0,0), limit = Math.min(400,int(args.limit,action==='find'?20:120))
  const deadline = Date.now() + 4000
  if (action === 'find') {
    if (!pattern) throw Error('Query required')
    if (target && !/^(ingress|compact|fold)(:[a-f0-9]{0,32})?$/.test(target)) throw Error('Invalid prefix')
    const hits = []
    let skip = offset
    for (const {v,m} of list()) {
      if (target && !m.target.startsWith(target)) continue
      const rows = v.get(m.target,false).body.toString().split('\n')
      for (const [n,col] of matching(rows,pattern,limit-hits.length+skip,deadline)) {
        if (skip) { skip--; continue }
        hits.push({target:m.target,line:n+1,column:col,matchColumn:col,snippet:slice(rows[n],col-80,col+160)})
      }
      if (hits.length >= limit) break
    }
    if (hits.length && args.index!==true) recall(home,id,hits.map(h=>h.target))
    const {preset} = sessionSettings(state(home,id))
    return args.limit===undefined && hits.length===20 && preset!=='paper-v1'
      ? { hits, truncated:true, narrowingHint:'20 matches returned. Narrow the query or target, or continue with offset '+(offset+20)+'.' }
      : { hits }
  }
  if (action !== 'read') throw Error('Unknown action')
  const range = /^(fold:index|(?:ingress|fold|compact):[a-f0-9]{32})(?:#L([1-9]\d*)(?:-L?([1-9]\d*))?)?$/.exec(target)
  if (!range) throw Error('Invalid target')
  const key = range[1]
  let data
  if (key === 'fold:index') {
    data = directoryText(list().filter(({m}) => m.target.startsWith('fold:')).map(({m}) => m.target+' '+m.title))
  } else {
    for (const v of stores) {
      try {
        const {body,meta} = v.get(key)
        data = args.index && meta.index ? directoryText(meta.index) : body.toString()
        break
      } catch(e) { if (e.code !== 'ENOENT') throw e }
    }
    if (data === undefined) throw Error('Target unavailable or expired')
  }
  const rows = data.replace(/\n$/, '').split('\n')
  const first = Number(range[2] || 1), last = Number(range[3] || range[2] || rows.length)
  if (last < first) throw Error('Invalid range')
  const start = first - 1 + offset
  const result = { target:key, lines:[] }
  let room = 24000, column = int(args.column,0,0)
  for (const [i,matchColumn] of matching(rows.slice(start,last),pattern,limit+1,deadline)) {
    const line = i+start+1
    if (room <= 0 || result.lines.length >= limit) { result.nextLine = line; break }
    const row = rows[line-1]
    if (column && column>=row.length) break
    const from = boundary(row,column)
    const end = boundary(row,from+room)
    if (end===from && row.length) { result.nextLine = line; result.nextColumn = from; break }
    result.lines.push({line,text:row.slice(from,end)})
    // Keep the ordinary page cursor independent of a distant match.
    if (pattern && !result.hit && (from || end<row.length)) {
      const left = boundary(row,matchColumn-512)
      const right = boundary(row,left+1024)
      result.hit = {line,column:left,matchColumn,text:row.slice(left,right),more:right<row.length}
    }
    if (end<row.length) { result.nextLine = line; result.nextColumn = end; break }
    room -= end-from
    column = 0
  }
  if (result.lines.length && key!=='fold:index' && args.index!==true) recall(home,id,[key])
  return result
}
