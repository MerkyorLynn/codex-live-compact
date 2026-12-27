import { PolicyController, POLICY_PRIORS, resolvePreset, resolvePriceRates, resolveDefaultLambda,
  resolvePricingCliff, resolveCacheWriteMultiplier, computeBashIngressThreshold,
  measuredPreviewFloorBase, shouldOffloadMeasuredIngress } from './penro-policy.js'
import { digest } from './shadow.js'
import { readTargets, shellInputs, isShellTool } from './penro-read-targets.js'

export const usableWindow = s => s.window || 128000
export function proxyActive(s) {
  if (!s.proxy?.pid) return false
  try { process.kill(s.proxy.pid,0); return true } catch { return false }
}
function prefixProtected(s) {
  return !proxyActive(s) || s.proxy.guard==='on' ||
    (s.proxy.guard!=='off' && s.proxy.protectedPrefix===true)
}

const POLICY_REV = 2

// Persist only data. Restore the controller and estimator prototypes on each hook.
export function policy(s) {
  const cfg = {
    preset:resolvePreset(s.preset), usableWindow:usableWindow(s),
    lambda:resolveDefaultLambda(s.model), rates:resolvePriceRates(s.model),
    cliff:resolvePricingCliff(s.model), cacheWriteMultiplier:resolveCacheWriteMultiplier(s.model)
  }
  const p = new PolicyController(cfg)
  if (s.policy?.settings.preset === cfg.preset) {
    const {est,...rest} = s.policy
    Object.assign(p,rest)
    Object.assign(p.est,est)
    p.updateConfig(cfg)
    // A legacy fold could leave an unlock behind even after clearing its latch.
    if (!Number.isInteger(p.policyRev) || p.policyRev < POLICY_REV) p.revokeActiveSplit()
  }
  p.policyRev = POLICY_REV
  s.policy = p
  return p
}
export function ingressPolicy(s, failed = false, {pureRead=false,protectedPrefix=prefixProtected(s)}={}) {
  const p = policy(s)
  const latest = s.latest || 0
  const args = [p.cfg.rates,p.cfg.cacheWriteMultiplier,latest,p.getCarrySteps()]
  const q = p.getOffloadPrior()
  const base = computeBashIngressThreshold(...args,POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS,q)
  const keepRead = !failed && pureRead && latest < p.cfg.usableWindow * 0.65
  const floor = failed ? POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS : keepRead ? 12*1024/4 : 0
  const pressure = p.settings.preset==='latest' && protectedPrefix
    ? p.cfg.usableWindow - Math.max(s.brakingMargin || 0,16000) - latest : Infinity
  // The runner tests bytes > threshold*4 before it has a measured preview.
  // Include a result landing exactly on the host's braking line.
  const early = Math.max(2*POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS,pressure-1)
  return {
    threshold:Math.max(floor,Math.min(base,early)),
    worth(total,preview,body) {
      if (total<=floor) return false
      if (total>=pressure) return total>=2*measuredPreviewFloorBase(preview,body)
      return shouldOffloadMeasuredIngress(...args,total,preview,q,POLICY_PRIORS.DEFAULT_READ_HARD_CAP,body)
    }
  }
}
export function register(s,target) {
  const p = policy(s)
  const queue = s.trials ??= []
  if (queue.length >= 256) {
    queue.shift()
    if (!p.est.experimental) p.onOffloadOutcome(false)
  }
  queue.push({target,step:s.steps || 0,at:p.registerOffload()})
}
function expire(s,p,all) {
  if (p.est.experimental) return
  s.trials = (s.trials || []).filter(t=>{
    if (!all && s.steps - t.step < Math.round(p.getReuseTau())) return true
    p.onOffloadOutcome(false)
    return false
  })
}
export function feedback(s,targets) {
  if (!targets.length) return
  const p = policy(s)
  // Persist across short-lived hook and MCP processes. Never evict a source
  // mid-turn, which would let pagination train the estimator a second time.
  const seen = s.recalled ??= []
  for (const target of new Set(targets)) {
    if (seen.length >= 256) break
    const key = target.replace(/#L\d+(?:-L?\d+)?$/,'')
    if (key==='fold:index') continue
    const hash = digest(key)
    if (seen.includes(hash)) continue
    seen.push(hash)
    const i = s.trials?.findIndex(t=>t.target === key) ?? -1
    if (i >= 0) {
      const [t] = s.trials.splice(i,1)
      if (p.est.experimental) p.registerReread(t.at)
      else p.onOffloadOutcome(true)
    }
    if (/^(compact:|fold:|history\.txt|catalog\/)/.test(key)) p.onReuseObserved(p.getReuseTau(),true)
  }
}
export function observeRead(s,name,args,failed) {
  if (failed || !name || name.endsWith('live_compact_context')) return
  const tool = name.toLowerCase()
  const raw = typeof args === 'string' ? args : JSON.stringify(args || {})
  const targets = readTargets(tool,raw)
  let input
  try { input = JSON.parse(raw) } catch { return }
  const shell = isShellTool(tool)
  const command = input?.command ?? input?.cmd
  const paths = shell && typeof command === 'string' ? shellInputs(command)
    : /^(read|read_file|view|grep|rg|search)$/.test(tool) ? [input?.path,input?.file_path] : []
  const seen = s.files ??= {}
  const step = s.steps || 0
  for (const path of new Set(paths)) {
    if (typeof path !== 'string') continue
    const ref = /(?:^|[\\/])(ingress|fold|compact)-([a-f0-9]{32})\.txt$/.exec(path)
    if (ref) { targets.push(ref[1]+':'+ref[2]); continue }
    const key = digest(path.replaceAll('\\','/'))
    if (seen[key] < step) policy(s).onReuseObserved(step-seen[key])
    seen[key] = step
    if (Object.keys(seen).length > 256) delete seen[Object.keys(seen)[0]]
  }
  if (targets.length) feedback(s,targets)
}
export function userTurn(s) {
  const p = policy(s)
  expire(s,p,true)
  p.onUserTurn()
  s.recalled = []
  s.files = {}
}
export function decide(s,nodes) {
  const p = policy(s)
  s.steps = (s.steps || 0)+1
  expire(s,p,false)
  const d = p.decide(nodes,s.latest ?? nodes.reduce((n,v)=>n+v.tokens,0))
  s.brakingMargin = d.brakingMargin
  return d
}
export function compacted(s,event) {
  const p = policy(s)
  if (p.est.experimental) s.intervals = [...(s.intervals || []),p.est.intervalSteps].slice(-256)
  p.onCompacted(event)
  s.strikes = 0
  delete s.outstanding
}
