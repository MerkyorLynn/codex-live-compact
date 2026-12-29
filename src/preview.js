import { jsonWindows, members, slice } from './json-spans.js'
export const tokens = text => Math.ceil(Buffer.byteLength(text) / 4)
export const diagnostic = /\b(?:error\w*|fail(?:ed|ure|ures)?|panic|fatal|traceback|exception|assertion\w*|not ok|exit (?:code|status))\b|\b\w+(?:Exception|Error)\b|^\s*(?:at |File "|E +|✖|×|FAIL\s)|^(?:diff --git|@@|[+-]{3} )/i
function keys(text,obj) {
  if (!obj || typeof obj!=='object' || Array.isArray(obj)) return ''
  let names = '', count = 0
  for (const {rawKey} of members(text,text.indexOf('{'))) {
    if (count++===24 || names.length+rawKey.length+2>320) break
    names += (names ? ', ' : '')+rawKey
  }
  return names ? ' · keys '+names : ''
}
function structured(text,lines) {
  if (!/^\s*[[{"0-9tfn-]/.test(text)) return ''
  try {
    const obj = JSON.parse(text)
    if (Array.isArray(obj)) return 'JSON array · '+obj.length+' entries'+keys(text,obj[0])
    if (obj && typeof obj==='object') return 'JSON object'+keys(text,obj)
    return 'JSON value'
  } catch {
    if (lines.length<2) return ''
    try {
      const first = JSON.parse(lines[0])
      for (let i=1;i<lines.length;i++) JSON.parse(lines[i])
      return 'NDJSON · '+lines.length+' records'+keys(lines[0],first)
    } catch { return '' }
  }
}
export function preview(text,target,bytes,exit,stderr='') {
  const lines = text.replace(/\n$/,'').split('\n')
  const label = structured(text,lines)
  const complete = label && text.length<=1450
  const edge = Math.floor(bytes/6)
  const head = lines.slice(0,30).join('\n')
  const tail = lines.slice(-35).join('\n')
  const end = text.length-Number(text.endsWith('\n'))
  const windows = [{start:0,end:Math.min(head.length,1450,edge)}]
  const labels = []
  let room = 1800, offset = 0
  for (let i=0; i<lines.length && room>0; i++) {
    const line = lines[i], at = line.search(diagnostic)
    if (at>=0) {
      const prefix = '[L'+(i+1)+'] '
      const start = offset+Math.max(0,at-100)
      const stop = Math.min(offset+line.length,offset+at+300,start+room-prefix.length)
      if (stop<=start) break
      windows.push({start,end:stop})
      labels.push(prefix)
      room -= stop-start+prefix.length
    }
    offset += line.length+1
  }
  windows.push({start:end-Math.min(tail.length,1650,edge),end})
  const samples = label ? jsonWindows(text,windows) : windows.map(w=>slice(text,w.start,w.end))
  const parts = [label,complete ? text.slice(0,end) : samples[0]]
  if (!complete) for (const [i,prefix] of labels.entries()) if (samples[i+1]) parts.push(prefix+samples[i+1])
  if (stderr && !label) parts.push('[stderr]\n'+slice(stderr,stderr.length-700))
  if (!complete) parts.push('[…]',samples.at(-1))
  if (exit!=null) parts.push('[exit code '+exit+']')
  const range = lines.length===1 ? '#L1' : '#L'+(lines.length>30 ? 30 : 1)+'-L'+Math.min(150,lines.length)
  const read = {action:'read',target:target+range,...(lines.length===1 && {column:0})}
  parts.push('[shadow:'+target+'] (lines 1..'+lines.length+', '+bytes+
    ' bytes)\nRecall omitted lines via live_compact_context: '+JSON.stringify(read)+' or '+
    JSON.stringify({action:'find',target,query:'...'}))
  return parts.filter(Boolean).join('\n')+'\n'
}
