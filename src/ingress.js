import { state, targetId, vault } from './shadow.js'
import { economics, tokens, preview } from './penro-policy.js'

export function archive(home, id, bytes, { code, stderr, mcp = false, failed = false } = {}) {
  if (bytes.length < 5200) return
  const text = bytes.toString()
  if (text.includes('\0') || !Buffer.from(text).equals(bytes)) return
  const policy = economics(state(home, id))
  if (tokens(text) <= policy.threshold) return
  const target = targetId('ingress')
  const sample = preview(text, target, bytes.length, code, stderr)
  if (!policy.worth(tokens(text), tokens(sample), failed || Boolean(code))) return
  // The native host rejects updatedMCPToolOutput. Account for all inline bytes.
  const inline = mcp ? bytes.length : Buffer.byteLength(sample)
  vault(home, id).put(target, bytes, { inline, code, mcp })
  state(home, id, s => {
    s.archived = (s.archived || 0) + 1
    s.raw = (s.raw || 0) + bytes.length
    s.inline = (s.inline || 0) + inline
  })
  return { sample, target }
}
