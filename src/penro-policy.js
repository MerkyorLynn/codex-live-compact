// Adapted from Penro Loop 1.1.0 by Xiangjin Xie. Apache-2.0, see NOTICE.
// Relative input / cached / output priors, not a price quote for any model.
const K = 10, O = 60, carry = 6
export const tokens = text => Math.ceil(Buffer.byteLength(text) / 4)
export function economics(s = {}) {
  const q = (1 + (s.hits || 0)) / (10 + Math.max(s.hits || 0, s.archived || 0))
  const latest = s.latest || 12000
  const cost = n => latest + O * 350 + (K - 1) * 400 + K * n
  const threshold = Math.min(12000, Math.ceil(1300 + q * cost(1000) / (K + carry)))
  const worth = (total, preview, failed) =>
    total > Math.max(threshold, failed ? 8000 : 0) && total >= 2 * (preview + 90) &&
    (total - preview) * (K + carry) > q * cost(Math.min(total, 12000))
  const stageGain = (s.noise || 0) * carry - (latest + O * 350 + (K - 1) * 650)
  return { q, threshold, worth, stageGain }
}
export const diagnostic = /\b(?:error\w*|fail(?:ed|ure|ures)?|panic|fatal|traceback|exception|assertion\w*|not ok|exit (?:code|status))\b|\b\w+(?:Exception|Error)\b|^\s*(?:at |File "|E +|✖|×|FAIL\s)|^(?:diff --git|@@|[+-]{3} )/i
function structured(text, lines) {
  if (!/^\s*[[{]/.test(text)) return ''
  const keys = obj => Object.keys(obj || {}).slice(0, 24).join(', ').slice(0, 320)
  try {
    const obj = JSON.parse(text)
    return Array.isArray(obj) ? 'JSON array · ' + obj.length + ' entries · first keys ' + keys(obj[0])
      : 'JSON keys ' + keys(obj)
  } catch {
    try {
      if (lines.length > 1 && [...lines.slice(0,8), ...lines.slice(-8)].every(l => JSON.parse(l)))
        return 'NDJSON · ' + lines.length + ' records · keys ' + keys(JSON.parse(lines[0]))
    } catch { /* ordinary logs */ }
  }
  return ''
}
export function preview(text, target, bytes, exit, stderr = '') {
  const lines = text.replace(/\n$/, '').split('\n')
  // Leave room for recall instructions in the savings budget of short logs.
  const edge = Math.floor(bytes / 6)
  const parts = [structured(text, lines), lines.slice(0,30).join('\n').slice(0,Math.min(1450,edge))]
  let room = 1800
  for (let i = 0; i < lines.length && room > 0; i++) {
    const at = lines[i].search(diagnostic)
    if (at < 0) continue
    const part = '[L' + (i+1) + '] ' + lines[i].slice(Math.max(0,at-100), at+300)
    parts.push(part.slice(0, room))
    room -= part.length
  }
  if (stderr) parts.push('[stderr]\n' + stderr.slice(-700))
  parts.push('[…]', lines.slice(-35).join('\n').slice(-Math.min(1650,edge)))
  if (exit != null) parts.push('[exit code ' + exit + ']')
  parts.push('[shadow:' + target + '] (lines 1..' + lines.length + ', ' + bytes +
    ' bytes)\nRecall omitted lines via live_compact_context: ' +
    JSON.stringify({action:'read',target:target+'#L30-L80'}) + ' or ' +
    JSON.stringify({action:'find',target,query:'...'}))
  return parts.filter(Boolean).join('\n') + '\n'
}
