import { PolicyController, POLICY_PRIORS, resolvePreset, resolvePriceRates, resolveDefaultLambda,
  resolvePricingCliff, resolveCacheWriteMultiplier, computeBashIngressThreshold,
  shouldOffloadMeasuredIngress } from './penro-policy.js'
import { digest } from './shadow.js'
import { readTargets, shellInputs } from './penro-read-targets.js'

// Persist only data. Restore the controller and estimator prototypes on each hook.
export function policy(s) {
  const cfg = {
    preset:resolvePreset(s.preset), usableWindow:s.window || 128000,
    lambda:resolveDefaultLambda(s.model), rates:resolvePriceRates(s.model),
    cliff:resolvePricingCliff(s.model), cacheWriteMultiplier:resolveCacheWriteMultiplier(s.model)
  }
  const p = new PolicyController(cfg)
  if (s.policy?.settings.preset === cfg.preset) {
    const {est,...rest} = s.policy
    Object.assign(p,rest)
    Object.assign(p.est,est)
    p.updateConfig(cfg)
  }
  s.policy = p
  return p
}
export function ingressPolicy(s, failed = false) {
  const p = policy(s)
  const args = [p.cfg.rates,p.cfg.cacheWriteMultiplier,s.latest || 0,p.getCarrySteps()]
  const q = p.getOffloadPrior()
  const base = computeBashIngressThreshold(...args,POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS,q)
  return {
    threshold:Math.max(base,failed ? POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS : 0),
    worth:(total,preview,body) => shouldOffloadMeasuredIngress(...args,total,preview,q,
      POLICY_PRIORS.DEFAULT_READ_HARD_CAP,body)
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
  const p = policy(s)
  for (const key of new Set(targets)) {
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
  const shell = /^(bash|sh|shell|zsh|exec|exec_command|run_command)$/.test(tool)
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
  feedback(s,targets)
}
export function userTurn(s) {
  const p = policy(s)
  expire(s,p,true)
  p.onUserTurn()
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
