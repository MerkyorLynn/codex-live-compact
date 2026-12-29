// Offsets refer to the original UTF-16 source. Call only after JSON.parse
// validates the document (or individual records for NDJSON).
export function boundary(text,offset) {
  const n = Math.max(0,Math.min(text.length,offset))
  return n && /[\uD800-\uDBFF]/.test(text[n-1]) && /[\uDC00-\uDFFF]/.test(text[n]) ? n-1 : n
}
export function slice(text,start,end=text.length) {
  return text.slice(boundary(text,start),boundary(text,end))
}

// Avoid a recursive parser or a backtracking string regexp on multi-MiB
// tokens. Escaped quotes and braces inside strings have no structural role.
function tokenEnd(text,start) {
  if (text[start]==='"') {
    let i = start+1
    for (;;) {
      const quote = text.indexOf('"',i)
      if (quote<0) throw SyntaxError('Unterminated string')
      let back = quote
      while (text[back-1]==='\\') back--
      if ((quote-back)%2===0) return quote+1
      i = quote+1
    }
  }
  if ('[]{}:,'.includes(text[start])) return start+1
  let end = start+1
  while (end<text.length && !/[\s,}\]]/.test(text[end])) end++
  return end
}
function space(text,i) {
  while (i<text.length && /\s/.test(text[i])) i++
  return i
}
function valueEnd(text,start) {
  let depth = 0, i = start
  do {
    if (i>=text.length) throw SyntaxError('Missing JSON value')
    const c = text[i]
    if (c==='{' || c==='[') depth++
    if (c==='}' || c===']') depth--
    i = tokenEnd(text,i)
    if (depth) i = space(text,i)
  } while (depth)
  return i
}
export function* members(text,offset=0) {
  let i = space(text,offset)
  const object = text[i]==='{'
  if (!object && text[i]!=='[') throw SyntaxError('Expected container')
  i = space(text,i+1)
  while (i<text.length && text[i]!=='}' && text[i]!==']') {
    let key, rawKey
    if (object) {
      const end = tokenEnd(text,i)
      rawKey = text.slice(i,end)
      key = JSON.parse(rawKey)
      i = space(text,space(text,end)+1)
    }
    const end = valueEnd(text,i)
    yield {key,rawKey,start:i,end}
    i = space(text,end)
    if (text[i]===',') i = space(text,i+1)
  }
}
export function fieldSpan(text,key,offset=0) {
  let found
  // JSON.parse selects the last occurrence, including escaped key names.
  for (const member of members(text,offset)) if (member.key===key) found = member
  return found
}
export function rawField(text,key) {
  const span = fieldSpan(text,key)
  if (span) return text.slice(span.start,span.end)
}

// Clip every preview window in one pass. If a cut would bisect a token,
// omit the token from that edge, including whole strings and exponents.
export function jsonWindows(text,windows) {
  const cuts = windows.flatMap(w=>['start','end'].map(side=>({w,side,at:w[side]}))).sort((a,b)=>a.at-b.at)
  let i = 0
  for (let start=space(text,0); start<text.length && i<cuts.length;) {
    const end = tokenEnd(text,start)
    while (i<cuts.length && cuts[i].at<=end) {
      const {w,side,at} = cuts[i++]
      if (at>start && at<end) w[side] = side==='start' ? end : start
    }
    start = space(text,end)
  }
  return windows.map(({start,end})=>text.slice(start,end))
}
