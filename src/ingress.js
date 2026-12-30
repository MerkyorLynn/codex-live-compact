import { state, targetId, vault } from './shadow.js'
import { tokens, preview } from './preview.js'
import { ingressPolicy, register } from './session-policy.js'
import { applyHostConfig } from './config.js'

// Proxy callers already hold the session lock. Native hooks take it once here.
export function archive(home,id,bytes,options={}) {
  let result
  state(home,id,s=>{
    if (s.disabled || s.frozen) return
    applyHostConfig(home,s)
    result = archiveOutput(home,id,s,bytes,options)
  })
  return result
}
export function archiveOutput(home,id,s,bytes,{ code, stderr, mcp=false, wire=false, failed=false,
    pureRead=false, protectedPrefix }={}) {
  if (s.frozen || s.disabled) return
  const pricing = ingressPolicy(s,failed || Boolean(code),{pureRead:code===0 && pureRead,protectedPrefix,
    incomingWireTokens:wire ? Math.ceil(bytes.length/4) : 0})
  if (bytes.length <= pricing.threshold*4) return
  const text = bytes.toString()
  if (text.includes('\0') || !Buffer.from(text).equals(bytes)) return
  const target = targetId('ingress')
  // Wire results already carry their status. Match the cached replay exactly.
  const sample = preview(text,target,bytes.length,wire ? undefined : code,stderr)
  const body = sample.slice(0,sample.lastIndexOf('[shadow:'))
  if (!pricing.worth(tokens(text),tokens(sample),tokens(body))) return
  const inline = mcp && !wire ? bytes.length : Buffer.byteLength(sample)
  vault(home,id).put(target,bytes,{inline,code,mcp,wire})
  s.archived = (s.archived || 0)+1
  s.raw = (s.raw || 0)+bytes.length
  s.inline = (s.inline || 0)+inline
  if (wire || !mcp) register(s,target)
  return {sample,target}
}
