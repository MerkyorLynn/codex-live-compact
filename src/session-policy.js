import { PolicyController, POLICY_PRIORS, resolvePreset, resolvePriceRates, resolveBillingRegime,
  resolvePricingCliff, resolveCacheWriteMultiplier, computeBashIngressThreshold,
  measuredPreviewFloorBase, shouldOffloadMeasuredIngress } from './penro-policy.js'
import { digest } from './shadow.js'
import { billingMode, parseUsableWindow } from './config.js'
import { readTargets, shellInputs, isShellTool } from './penro-read-targets.js'

export function sessionSettings(s) {
  // A live proxy owns the environment defaults, including the absence of a cap.
  // Recompute the ceiling so a newer host report or config change still takes effect.
  const saved = s.proxy?.overrides && proxyActive(s) ? s.proxy.overrides : undefined
  const cap = s.userUsableWindow ?? saved?.usableWindow ?? parseUsableWindow(process.env.CODEX_LIVE_COMPACT_USABLE_WINDOW) ?? 0
  // Codex reports usable context, but Total auto-compaction uses 9/10 of raw context.
  // The resolved model can cap a larger configured window before reporting it.
  const configured = s.rawWindow || s.configWindow
  const raw = s.window > 0 ? Math.min(configured ?? Infinity,Math.round(s.window / 0.95)) : configured ?? 128000
  const native = Math.floor(raw * 9 / 10)
  const ceiling = Math.min(native, s.window || Infinity, s.autoCompactLimit || Infinity,
    cap > 0 ? Math.max(4096,cap) : Infinity)
  return {billingMode:billingMode(s.billingMode ?? saved?.billingMode),usableWindow:cap,
    preset:resolvePreset(s.preset ?? saved?.preset),ceiling}
}
export function usableWindow(s) {
  return sessionSettings(s).ceiling
}
export function effectiveLatest(s,wireTokens) {
  if (wireTokens == null) return s.latest || 0
  if (s.latest > 0 && Number.isSafeInteger(s.latestWireTokens)) {
    const delta = s.latest-s.latestWireTokens
    // Only an exact replay can use a measurement below the byte estimate.
    // For changed history carry positive provider overhead alone.
    if (s.proxy?.history && s.proxy.history===s.latestWireHistory && s.proxy.wireTokens===wireTokens)
      return Math.max(0,wireTokens+delta)
    return wireTokens + Math.max(0,delta)
  }
  // An unpaired hook sample can still describe the entire pre-edit history.
  if (s.edits?.length) return wireTokens
  return Math.max(s.latest || 0,wireTokens)
}
export function proxyActive(s) {
  if (!s.proxy?.pid) return false
  try { process.kill(s.proxy.pid,0); return true } catch { return false }
}
function prefixProtected(s) {
  return !proxyActive(s) || s.proxy.guard==='on' ||
    (s.proxy.guard!=='off' && s.proxy.protectedPrefix===true)
}

const POLICY_REV = 2

export function policyConfig(s) {
  const settings = sessionSettings(s)
  const explicitRates = s.priceRates ?? s.explicitRates
  const regime = resolveBillingRegime({
    provider:s.proxy?.localUpstream || s.configLocal || s.reportedLocal ? 'local' : s.provider,
    model:s.model,baseUrl:s.baseUrl,cost:s.cost,explicitRates,billingMode:settings.billingMode
  })
  const unmetered = regime==='local' || regime==='flat'
  return {
    preset:settings.preset, usableWindow:settings.ceiling,
    model:s.model,regime,
    uncachedObserved:s.uncachedObserved ?? (s.observedRequests>=3 && s.observedCacheReads===0),
    rates:resolvePriceRates(s.model,explicitRates,s.cost,regime),
    rentCost:unmetered ? () => 0 : undefined,
    cliff:unmetered ? undefined : resolvePricingCliff(s.model),
    cacheWriteMultiplier:unmetered ? 1 : resolveCacheWriteMultiplier(s.model,s.cost)
  }
}
// Persist only data. Restore the controller and estimator prototypes on each hook.
export function policy(s) {
  const cfg = policyConfig(s)
  const p = new PolicyController(cfg)
  if (s.policy?.settings.preset === cfg.preset) {
    const {est,...rest} = s.policy
    Object.assign(p,rest)
    Object.assign(p.est,est)
    if (p.cfg.regime!==cfg.regime) p.rentDone = p.rentActive = p.rentSummary = p.rentMixed = 0
    p.updateConfig(cfg)
    // A legacy fold could leave an unlock behind even after clearing its latch.
    if (!Number.isInteger(p.policyRev) || p.policyRev < POLICY_REV) p.revokeActiveSplit()
  } else if (s.policy) {
    // The freeze belongs to the last compaction, independent of the preset.
    p.postFoldRemaining = s.policy.postFoldRemaining ?? 0
    p.justCompacted = !!s.policy.justCompacted
  }
  p.policyRev = POLICY_REV
  s.policy = p
  return p
}
export const TARGETED_READ_BYTES = 12*1024
export function ingressPolicy(s, failed = false, {pureRead=false,protectedPrefix=prefixProtected(s),
    wireTokens=s.proxy?.editedWireTokens ?? s.proxy?.wireTokens,incomingWireTokens=0}={}) {
  const p = policy(s)
  const latest = effectiveLatest(s,wireTokens)
  const args = [p.cfg.rates,p.cfg.cacheWriteMultiplier,latest,p.getCarrySteps()]
  const q = p.getOffloadPrior()
  const base = computeBashIngressThreshold(...args,POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS,q)
  const keepRead = !failed && pureRead && latest < p.cfg.usableWindow * 0.65
  const floor = failed ? POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS : keepRead ? TARGETED_READ_BYTES/4 : 0
  // The pressure test below adds the candidate. A projected request already
  // includes it, while the hook's last usage report predates it.
  const before = incomingWireTokens && wireTokens!=null
    ? effectiveLatest(s,Math.max(0,wireTokens-incomingWireTokens)) : latest
  const pressure = p.settings.preset==='latest' && protectedPrefix
    ? p.cfg.usableWindow - Math.max(s.brakingMargin || 0,16000) - before : Infinity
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
export function decide(s,nodes,options) {
  const p = policy(s)
  s.steps = (s.steps || 0)+1
  expire(s,p,false)
  // Hook nodes accumulate across requests and cannot measure a projected wire.
  const measured = nodes.reduce((n,v)=>n+v.tokens,0)
  const latest = s.proxy || s.latestWireTokens!=null ? effectiveLatest(s,measured) : s.latest ?? measured
  const d = p.decide(nodes,latest,options)
  s.brakingMargin = d.brakingMargin
  return d
}
export function revokeAuthorization(s) {
  delete s.outstanding
  const view = s.proxy
  if (!view) return
  delete view.authorization
  delete view.fingerprint
  delete view.scope
  delete view.effectiveTokens
  delete view.eligibility
}
export function compacted(s,event) {
  const p = policy(s)
  if (p.est.experimental) s.intervals = [...(s.intervals || []),p.est.intervalSteps].slice(-256)
  p.onCompacted(event)
  s.strikes = 0
  // Native PostCompact and proxy edits both retire the pre-compaction grant.
  revokeAuthorization(s)
}
