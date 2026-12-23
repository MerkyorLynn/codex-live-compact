import { runInNewContext } from 'node:vm'
import { vault, state, stats, session, targetId } from './shadow.js'
import { directoryText } from './bridge.js'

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
function recall(home,id) {
  state(home,id,s => { s.hits = (s.hits || 0) + 1 })
}
export function context(home, id, args) {
  session(id)
  const { action, target, query } = args
  if (action === 'stats') return stats(home,id).sessions[0]
  const stores = lineage(home,id)
  const list = () => stores.flatMap(v => v.list().map(m => ({ v,m })))
  if (action === 'fold' || action === 'checkpoint') {
    const summary = args.summary || args.text
    if (typeof summary !== 'string' || !summary.trim() || summary.length > 32000) throw Error('Provide a stage summary')
    const refs = list().map(({m}) => m.target)
    const key = targetId('fold')
    const body = JSON.stringify({ summary, decisions:args.decisions, files:args.files,
      failures:args.failures, next:args.next }, null, 2) + '\n' + directoryText(refs)
    stores[0].put(key,body,{ title:summary.slice(0,100) })
    state(home,id,s => { s.folds = (s.folds || 0)+1; s.noise = s.lastNoise = 0 })
    return { target:key, index:'fold:index', references:refs.length }
  }
  const pattern = matcher(query,args.regex)
  const offset = int(args.offset,0,0), limit = Math.min(200,int(args.limit,50))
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
        hits.push({target:m.target, line:n+1, snippet:rows[n].slice(Math.max(0,col-80),col+160)})
      }
      if (hits.length >= limit) break
    }
    if (hits.length) recall(home,id)
    return { hits }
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
  let room = 12000, column = int(args.column,0,0)
  for (const [i] of matching(rows.slice(start,last),pattern,limit+1,deadline)) {
    const line = i+start+1
    if (room <= 0 || result.lines.length >= limit) { result.nextLine = line; break }
    const value = rows[line-1].slice(column)
    result.lines.push({ line,text:value.slice(0,room) })
    if (value.length > room) { result.nextLine = line; result.nextColumn = column+room; break }
    room -= value.length
    column = 0
  }
  if (result.lines.length) recall(home,id)
  return result
}
