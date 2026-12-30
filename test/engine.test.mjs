import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {temp} from '../scripts/helpers.js'
import {context} from '../src/context.js'
import {state} from '../src/shadow.js'
import {handle} from '../src/index.js'
import {hookUsage,readTelemetry} from '../src/telemetry.js'
import {archive} from '../src/ingress.js'
import {policy,decide,compacted,userTurn,observeRead} from '../src/session-policy.js'
import {computeFixedCompactionCost,resolvePriceRates,resolvePricingCliff,resolveCacheWriteMultiplier,validateDeletionBoundary,
  SessionEstimators,resolvePreset} from '../src/penro-policy.js'
import {readTargets,failedCalls} from '../src/penro-read-targets.js'
import {readable,recoverBody} from '../src/penro-structure-view.js'

// Keep a fixed 64K decision window and price ratio for authorization tests.
const tailConfig={window:76000,autoCompactLimit:64000,model:'gpt-6-luna'}
const work=Array.from({length:18},(_,i)=>({id:'w'+i,kind:'work',tokens:1500,complete:true}))
const prompt={id:'u',kind:'user',tokens:50,complete:true}
function checkTail(d,firstProtected) {
  const {completedNodes,activeWorkNodes}=d.inventory
  assert.equal(d.protectedTailStartId,activeWorkNodes[firstProtected]?.id)
  const expected=[...completedNodes,...activeWorkNodes.slice(0,firstProtected)].map(n=>n.id)
  assert.deepEqual(d.authorizedWorkIds,expected)
  assert.deepEqual(d.authorizedIds,expected)
  if (expected.length) assert.ok(validateDeletionBoundary(d,expected))
  for (const node of activeWorkNodes.slice(firstProtected))
    assert.equal(validateDeletionBoundary(d,[node.id]),false)
}
function unlockTail(preset) {
  const s={...tailConfig,latest:63700,preset}
  const d=decide(s,[prompt,...work.slice(0,6)])
  assert.equal(d.emergencyTailRelaxed,true)
  checkTail(d,5)
  s.latest=32000
  return JSON.parse(JSON.stringify(s))
}
test('emergency authorization follows the advancing tail and resets on the next user turn',()=>{
  const s=unlockTail()
  checkTail(decide(s,[prompt,...work.slice(0,7)]),5)
  const advanced=decide(s,[prompt,...work])
  assert.equal(advanced.shouldNotify,false)
  const split=work.length-advanced.protectedCount
  assert.ok(split>5)
  checkTail(advanced,split)
  assert.equal(s.policy.emergencyTailStartId,undefined)
  userTurn(s)
  checkTail(decide(s,[...work.slice(0,2),prompt,...work.slice(2)]),0)
})
test('a removed emergency marker cannot unlock the remaining tail or revive on retry',()=>{
  const s=unlockTail()
  checkTail(decide(s,[prompt,...work.slice(0,5)]),0)
  assert.equal(s.policy.emergencyTailStartId,undefined)
  checkTail(decide(s,[prompt,...work.slice(0,6)]),0)
})
test('a completed-work notice protects the entire active tail despite an earlier unlock',()=>{
  const s=unlockTail()
  s.latest=63700
  const done={...work[0],id:'done',tokens:35000}
  const d=decide(s,[done,prompt,...work.slice(0,6)])
  assert.equal(d.mode,'urgent')
  assert.deepEqual(d.candidateIds,['done'])
  checkTail(d,0)
  assert.equal(s.policy.emergencyTailStartId,undefined)
})
for (const notice of ['done','urgent']) {
  test('completed work ('+notice+') revokes the emergency split on the next quiet step',()=>{
    const done={...work[0],id:'done',tokens:13050}
    let s={...tailConfig}
    // Small recent deltas and pressure-dependent rent exercise the non-urgent done branch.
    // The default session takes the urgent branch with the same completed-only selection.
    if (notice==='done') policy(s).est.deltas=[500]
    const rentCost=({savedTokens,usableWindow,inputTokens})=>savedTokens*usableWindow/Math.max(1,usableWindow-inputTokens)
    for (const [count,latest,mode,split] of [[6,63700,'urgent',1],[7,63000,notice,0],[8,32000,'none',0]]) {
      const p=policy(s)
      if (notice==='done') p.updateConfig({...p.cfg,rentCost})
      const d=p.decide([done,prompt,...work.slice(0,count)],latest)
      assert.equal(d.mode,mode)
      assert.equal(d.emergencyTailRelaxed,count===6)
      assert.deepEqual(d.candidateIds,mode==='none' ? [] : d.authorizedWorkIds)
      checkTail(d,split)
      s=JSON.parse(JSON.stringify(s))
      assert.equal(s.policy.emergencyTailStartId,split ? 'w1' : undefined)
      assert.equal(s.policy.activeSplitUnlocked,split>0)
    }
  })
}
test('completed-only urgency keeps 13 eligible active groups locked on a persisted quiet step',()=>{
  const done={...work[0],id:'done',tokens:13050}
  const active=Array.from({length:20},(_,i)=>({...work[0],id:'w'+i}))
  let s={...tailConfig}
  for (const [count,latest,mode,split] of [[19,63700,'urgent',1],[20,63000,'urgent',0],[20,60500,'none',0]]) {
    s.latest=latest
    const d=decide(s,[done,prompt,...active.slice(0,count)])
    assert.equal(d.mode,mode)
    assert.equal(d.emergencyTailRelaxed,split>0)
    assert.deepEqual(d.candidateIds,mode==='none' ? [] : split ? ['done','w0'] : ['done'])
    if (mode==='none') assert.equal(count-d.protectedCount,13)
    checkTail(d,split)
    s=JSON.parse(JSON.stringify(s))
    assert.equal(s.policy.emergencyTailStartId,split ? 'w1' : undefined)
    assert.equal(s.policy.activeSplitUnlocked,split>0)
  }
})
test('3,000 persisted policy steps match continuous decisions and keep protected work unauthorized',()=>{
  for (const preset of ['latest','paper-v1','experimental']) {
    let s={...tailConfig,preset}
    const live=policy({...s})
    for (let turn=0;turn<50;turn++) {
      userTurn(s)
      live.onUserTurn()
      const done={...work[0],id:'done',tokens:(turn%5)*6500}
      const prefix=done.tokens ? [done,prompt] : [prompt]
      for (let step=0;step<20;step++) {
        const nodes=[...prefix,...work.slice(0,6+step)]
        s.latest=step===0 ? 63700 : step===1 && turn%2===0 ? 63000 : 32000
        const d=decide(s,nodes)
        assert.deepEqual(d,live.decide(nodes,s.latest))
        const split=d.authorizedWorkIds.length-d.inventory.completedNodes.length
        checkTail(d,split)
        s=JSON.parse(JSON.stringify(s))
        if (split===0) assert.equal(s.policy.emergencyTailStartId,undefined)
      }
    }
  }
})
test('fold-only decisions and their latch protect all active work after emergency unlock',()=>{
  const s=unlockTail()
  const summaries=['s0','s1'].map(id=>({id,kind:'summary',tokens:40000,complete:true}))
  for (const [latest,mode] of [[63700,'fold'],[32000,'none']]) {
    s.latest=latest
    const d=decide(s,[...summaries,prompt,...work.slice(0,6)])
    assert.equal(d.mode,mode)
    assert.equal(d.foldOnlyAuthorized,true)
    assert.equal(s.policy.emergencyTailStartId,undefined)
    assert.equal(d.protectedTailStartId,'w0')
    assert.deepEqual(d.authorizedWorkIds,[])
    assert.deepEqual(d.authorizedIds,['s0','s1'])
  }
})

for (const preset of ['latest','paper-v1','experimental']) {
  test('a revision 2 emergency unlock survives JSON reload ('+preset+')',()=>{
    const s=unlockTail(preset)
    assert.equal(s.policy.policyRev,2)
    const quiet=decide(s,[prompt,...work.slice(0,7)])
    assert.equal(quiet.mode,'none')
    checkTail(quiet,5)
    assert.equal(s.policy.activeSplitUnlocked,true)
    assert.equal(s.policy.emergencyTailStartId,'w5')
  })

  test('a completed summary fold revokes the emergency split across reloads ('+preset+')',()=>{
    const summaries=['s0','s1'].map(id=>({id,kind:'summary',tokens:8000,complete:true}))
    const active=Array.from({length:20},(_,i)=>({...work[0],id:'w'+i}))
    let s={...tailConfig,preset,latest:63700}
    const urgent=decide(s,[...summaries,prompt,...active.slice(0,18)])
    assert.equal(urgent.mode,'urgent')
    assert.equal(urgent.emergencyTailRelaxed,true)
    checkTail(urgent,9)
    s=JSON.parse(JSON.stringify(s))
    assert.equal(s.policy.activeSplitUnlocked,true)
    assert.equal(s.policy.emergencyTailStartId,'w9')

    s.latest=62000
    const fold=decide(s,[...summaries,prompt,...active.slice(0,19)])
    assert.equal(fold.mode,'fold')
    assert.equal(fold.foldOnlyAuthorized,true)
    assert.deepEqual(fold.authorizedIds,['s0','s1'])
    assert.deepEqual(fold.authorizedWorkIds,[])
    assert.equal(fold.protectedTailStartId,'w0')
    s=JSON.parse(JSON.stringify(s))
    assert.equal(s.policy.foldOnlyLatch,true)
    assert.equal(s.policy.activeSplitUnlocked,false)
    assert.equal(s.policy.emergencyTailStartId,undefined)

    function checkFoldedTail(saved) {
      const restored=JSON.parse(JSON.stringify(saved))
      restored.latest=46500
      const quiet=decide(restored,[{...summaries[0],id:'folded',tokens:500},prompt,...active])
      assert.equal(quiet.mode,'none')
      assert.equal(active.length-quiet.protectedCount,13)
      assert.equal(validateDeletionBoundary(quiet,['w9']),false)
      checkTail(quiet,0)
      assert.equal(restored.policy.policyRev,2)
      assert.equal(restored.policy.foldOnlyLatch,false)
      assert.equal(restored.policy.activeSplitUnlocked,false)
      assert.equal(restored.policy.emergencyTailStartId,undefined)
    }

    // Even a marked, latched snapshot must revoke the unlock before the summaries disappear.
    const latched=JSON.parse(JSON.stringify(s))
    Object.assign(latched.policy,{activeSplitUnlocked:true,emergencyTailStartId:'w9'})
    checkFoldedTail(latched)

    // Upgrade before completion, then finish the fold under the new policy.
    const legacy=JSON.parse(JSON.stringify(latched))
    delete legacy.policy.policyRev
    for (const saved of [s,legacy]) {
      compacted(saved,{kind:'fold',pool:'fold',removedTokens:16000,summaryTokens:500,removedSummaryCount:2})
      assert.equal(saved.policy.foldOnlyLatch,false)
      assert.equal(saved.policy.activeSplitUnlocked,false)
      assert.equal(saved.policy.emergencyTailStartId,undefined)
      checkFoldedTail(saved)
    }

    // v0.2.4 already completed the fold. There is no second compacted() callback.
    const completed=JSON.parse(JSON.stringify(s))
    delete completed.policy.policyRev
    Object.assign(completed.policy,{foldOnlyLatch:false,activeSplitUnlocked:true,emergencyTailStartId:'w9',justCompacted:true})
    checkFoldedTail(completed)
    completed.policy.policyRev=1
    checkFoldedTail(completed)
  })
}

test('rollout tail, incomplete records, once-only provider sample on all three hook paths',t=>{
  const home=temp(t)
  fs.mkdirSync(join(home,'sessions'))
  const path=join(home,'sessions','rollout-2026-alpha.jsonl')
  const usage={input_tokens:21345,cached_input_tokens:15001,reasoning_output_tokens:91,output_tokens:341}
  const event={type:'event_msg',payload:{type:'token_count',info:{model_context_window:320000,
    last_token_usage:usage,total_token_usage:{input_tokens:152901}}}}
  const raw=[{type:'session_meta',payload:{id:'alpha'}},{type:'turn_context',payload:{model:'ignored'}},
    {payload:{text:'a'.repeat(300000)}},{type:'turn_context',payload:{model:'gpt-6.2'}},event]
    .map(row=>JSON.stringify(row)).join('\n')+'\n{"broken":'
  fs.writeFileSync(path,raw)
  const req={transcript_path:path,session_id:'alpha'}
  assert.throws(()=>readTelemetry(home,{...req,session_id:'beta'}),/Foreign/)
  for (const hook_event_name of ['PreToolUse','PostModelRequest','UserPromptSubmit']) {
    handle(home,{...req,hook_event_name})
    const s=state(home,'alpha')
    assert.deepEqual(s.usage,usage)
    assert.equal(s.window,320000)
    assert.equal(s.policy.cfg.usableWindow,303157)
    assert.equal(s.model,'gpt-6.2')
    assert.equal(s.samples,1)
  }
  assert.equal(fs.readFileSync(path,'utf8'),raw)
  fs.appendFileSync(path,'\n'+JSON.stringify({...event,payload:{...event.payload,info:{last_token_usage:{input_tokens:49000}}}}))
  handle(home,{...req,hook_event_name:'PostModelRequest'})
  assert.equal(state(home,'alpha').policy.est.deltas.at(-1),12000)
})
test('rates, cliffs, write multiplier, exact suffix invalidation cost and bounded physical braking',()=>{
  assert.equal(computeFixedCompactionCost([2.5,.25,15],1.25,3500,500,1000),45000)
  for(const model of ['gpt-6.3-astra','vendor/gpt-6.2','gpt-5.4-2026-01-02']) assert.equal(resolvePricingCliff(model),272000)
  assert.equal(resolvePricingCliff('claude-opus-4-7'),200000)
  assert.equal(resolveCacheWriteMultiplier('claude-sonnet'),1.25)
  for(const model of ['o3-mini','o4-mini','claude-sonnet','deepseek-v4-flash','gpt-6.3','gpt-5-mini'])
    assert.ok(resolvePriceRates(model)[1]<resolvePriceRates(model)[0])
  assert.deepEqual(resolvePriceRates('model',[8,1,3]),[8,1,3])
  const e=new SessionEstimators()
  for(let i=0;i<50;i++) e.observeStep(i*100000,12000)
  assert.equal(e.getStepStats().gP90,12000)
  assert.ok(e.getBrakingMargin(8000,12000)<=2800)
  assert.equal(resolvePreset('vnext'),'latest')
  assert.throws(()=>resolvePreset('bad'))
})
test('late recall counts once, quiet turns recover tau, compaction history is bounded',t=>{
  const home=temp(t)
  const ctx=(action,args)=>context(home,'s',{action,...args})
  ctx('preset',{preset:'experimental'})
  const {target}=archive(home,'s',Buffer.from('a'.repeat(60000)))
  const prior=()=>policy(state(home,'s')).getOffloadPrior()
  const before=prior()
  ctx('read',{target})
  const after=prior()
  assert.ok(after>before)
  ctx('read',{target})
  assert.equal(prior(),after)
  const s={preset:'experimental'}
  policy(s).onReuseObserved(10,true)
  const miss=policy(s).getReuseTau()
  userTurn(s)
  userTurn(s)
  assert.ok(policy(s).getReuseTau()<miss)
  for(let i=0;i<300;i++) {
    decide(s,[])
    compacted(s,{kind:'native',removedTokens:0,summaryTokens:0,removedSummaryCount:0})
  }
  assert.equal(s.intervals.length,256)
  assert.equal(policy(s).getCarrySteps(),1)
})
test('reread detection respects quoting, paths and failed calls, structured view round trips',()=>{
  for(const command of ['cat .penro/tool-out/data.txt','cat .penro\\tool-out\\data.txt'])
    assert.deepEqual(readTargets('bash',JSON.stringify({command})),['tool-out/data.txt'])
  assert.deepEqual(readTargets('bash',JSON.stringify({command:'echo .penro/history.txt'})),[])
  assert.deepEqual([...failedCalls([{isError:true,resultFor:'a'},{resultErrors:{b:true}}])],['a','b'])
  const s={preset:'experimental'}
  observeRead(s,'bash',{command:'cat .penro/history.txt'},true)
  assert.equal(policy(s).est.archiveMisses,0)
  observeRead(s,'bash',{command:'cat .penro/history.txt'},false)
  assert.equal(policy(s).est.archiveMisses,1)
  const raw=' { "data" : "'+'🙂'.repeat(1800)+'","data":3 } '
  assert.equal(recoverBody(readable(raw)),raw)
})
test('CLI and MCP share session controls, hook fold saves a recoverable checkpoint without edits',t=>{
  const home=temp(t)
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,['bin/codex-live-compact.js',...args,
    '--session','a','--codex-home',home],{encoding:'utf8'}))
  assert.equal(run('preset','paper-v1').preset,'paper-v1')
  assert.equal(run('freeze').frozen,true)
  assert.equal(archive(home,'a',Buffer.from('a'.repeat(40000))),undefined)
  assert.equal(run('unfreeze').frozen,false)
  const receipt=context(home,'a',{action:'fold',summary:'work done',next:['tests']})
  assert.equal(receipt.mode,'append-only-hook')
  assert.equal(receipt.appliedToHistory,false)
  assert.equal(receipt.checkpointSaved,true)
  assert.match(JSON.stringify(context(home,'a',{action:'checkpoint',target:receipt.target})),/work done/)
  fs.mkdirSync(join(home,'sessions'))
  const path=join(home,'sessions','rollout-a.jsonl')
  fs.writeFileSync(path,JSON.stringify({type:'session_meta',payload:{id:'a'}}))
  const hook=hook_event_name=>handle(home,{session_id:'a',transcript_path:path,hook_event_name})
  hook('PreCompact')
  hook('PostCompact')
  assert.match(hook('UserPromptSubmit').hookSpecificOutput.additionalContext,/work done/)
})

test('model rates resolve exact names, family variants, aliases and host overrides',()=>{
  for (const [model,rates] of [
    ['openai/GPT-6.3-ASTRA-2026-12-01[1m]',[8,.4,40]],['gpt-6.2-astra-high',[8,.4,40]],
    ['gpt-6.2-sol',[2,.1,10]],['gpt-6.1-terra',[1,.05,5]],['gpt-6-luna',[.1,.01,.5]],
    ['gpt-6',[2,.1,10]],['google/gemini-4-carbon-high',[4,.2,20]],
    ['gemini-4-neon',[3,.15,15]],['gemini-pro-orchestrator-neon',[3,.15,15]],
    ['gemini-helium',[1.5,.075,7.5]],['gemini-4-hydrogen-xhigh',[1.5,.075,7.5]],
    ['deepseek-v4.1-flash-1214',[.15,.003,.6]],['deepseek-v4-pro-0813',[.66,.022,1.98]],
    ['deepseek-v4',[.66,.022,1.98]],['glm-5',[1,.2,3.2]],['glm-5.4',[1.4,.26,4.4]],
    ['zai/GLM-5.3-Flash',[.15,.03,.5]],['glm-5.3-flashx-legal',[.37,.075,1.25]],
    ['unlisted',[1,0.05,5]]
  ]) assert.deepEqual(resolvePriceRates(model),rates,model)
  assert.equal(resolvePricingCliff('gpt-6-luna'),272000)
  const host={input:7,cacheRead:1,output:10}
  assert.deepEqual(resolvePriceRates('gpt-6.3-astra',undefined,host),[7,1,10])
  assert.deepEqual(resolvePriceRates('gpt-6.3-astra',[8,2,12],host),[8,2,12])
  assert.equal(policy({model:'deepseek-v4.1-flash-1214'}).cfg.lambda,2)
})

test('direct PostModelRequest repeats preserve usage and advance once per request',t=>{
  const home=temp(t)
  const counts={input_tokens:50000,output_tokens:123}
  const usage={...counts,cached_input_tokens:40120,reasoning_output_tokens:41}
  for (const key of [undefined,'request_id','response_id']) {
    const session_id=key || 'anonymous'
    const report=(token_usage,id)=>handle(home,{session_id,hook_event_name:'PostModelRequest',
      ...(key && {[key]:id}),token_usage})
    const verify=(n,expected)=>{
      const s=state(home,session_id)
      assert.equal(s.samples,n,session_id)
      assert.equal(s.steps,n,session_id)
      assert.deepEqual(s.usage,expected)
    }
    report(usage,'first')
    report(counts,'first')
    report({...counts,cached_input_tokens:40120},'first')
    verify(1,usage)
    const zero={...counts,cached_input_tokens:0,reasoning_output_tokens:0}
    report(zero,'second')
    verify(2,zero)
    if (key) {
      report(counts,'third')
      report(counts,'third')
      verify(3,zero)
    } else {
      report({...counts,output_tokens:124})
      verify(3,{...zero,output_tokens:124})
    }
  }
})
for (const key of ['request_id','response_id']) {
  test('a delayed sparse '+key+' repeat leaves the newer request intact',t=>{
    const home=temp(t),session_id=key
    const counts={input_tokens:50000,output_tokens:123}
    const a={...counts,cached_input_tokens:40120,reasoning_output_tokens:41}
    const b={...counts,input_tokens:51000,cached_input_tokens:42000,reasoning_output_tokens:67}
    const report=(id,token_usage)=>handle(home,{session_id,hook_event_name:'PostModelRequest',
      [key]:id,model:'model-'+id,token_usage})
    report('A',a)
    report('A',counts)
    report('B',b)
    report('A',counts)
    const s=state(home,session_id)
    assert.equal(s.samples,2)
    assert.equal(s.steps,2)
    assert.equal(s.model,'model-B')
    assert.equal(s.latest,b.input_tokens)
    assert.deepEqual(s.usage,b)
  })
}
test('direct usage remembers both IDs for the 64 most recently seen requests',()=>{
  const s={},token_usage={input_tokens:100,output_tokens:10}
  const report=ids=>hookUsage(null,{hook_event_name:'PostModelRequest',token_usage,...ids},s)
  for (let i=0;i<64;i++) assert.equal(report({request_id:i,response_id:'response-'+i}),true)
  assert.equal(report({response_id:'response-0'}),false)
  assert.equal(report({request_id:64}),true)
  assert.equal(report({request_id:0}),false)
  assert.equal(report({request_id:1}),true)
  assert.equal(s.samples,66)
  assert.ok(!JSON.stringify(s).includes('response-'))
})
test('anonymous requests with identical token counts on different models count separately',t=>{
  const home=temp(t),session_id='model-switch'
  const token_usage={input_tokens:50000,output_tokens:123}
  const report=model=>handle(home,{session_id,hook_event_name:'PostModelRequest',model,token_usage})
  report('model-A')
  report('model-B')
  report('model-B')
  const s=state(home,session_id)
  assert.equal(s.samples,2)
  assert.equal(s.steps,2)
  assert.equal(s.model,'model-B')
})
test('anonymous usage respects prompt boundaries and explicit zero details',t=>{
  const home=temp(t),session_id='anonymous'
  const counts={input_tokens:50000,output_tokens:123}
  const report=details=>handle(home,{session_id,hook_event_name:'PostModelRequest',token_usage:{...counts,...details}})
  report({cached_input_tokens:40120,reasoning_tokens:41})
  report({reasoning_tokens:41})
  assert.equal(state(home,session_id).samples,1)
  assert.equal(state(home,session_id).usage.reasoning_output_tokens,41)
  report({cached_input_tokens:0})
  assert.equal(state(home,session_id).samples,2)
  assert.equal(state(home,session_id).usage.cached_input_tokens,0)
  handle(home,{session_id,hook_event_name:'UserPromptSubmit',prompt:'next request'})
  report({})
  assert.equal(state(home,session_id).samples,3)
  assert.equal(state(home,session_id).steps,3)
})
test('a later breakdown fills in a sparse direct report once for the same request',t=>{
  const home=temp(t),session_id='details'
  const counts={input_tokens:50000,output_tokens:123}
  const report=details=>handle(home,{session_id,hook_event_name:'PostModelRequest',request_id:'req-1',
    token_usage:{...counts,...details}})
  report({})
  report({input_tokens_details:{cached_tokens:40120},output_tokens_details:{reasoning_tokens:41}})
  report({})
  const s=state(home,session_id)
  assert.deepEqual(s.usage,{...counts,cached_input_tokens:40120,reasoning_output_tokens:41})
  assert.equal(s.samples,1)
  assert.equal(s.steps,1)
})
test('sparse hook repeats never erase rollout cache or double-train the controller',t=>{
  const home=temp(t)
  fs.mkdirSync(join(home,'sessions'))
  const transcript_path=join(home,'sessions','rollout-usage.jsonl')
  const usage={input_tokens:50000,output_tokens:123,cached_input_tokens:40120,reasoning_output_tokens:41}
  const event=total=>JSON.stringify({payload:{type:'token_count',info:{
    total_token_usage:{input_tokens:total},last_token_usage:usage}}})+'\n'
  fs.writeFileSync(transcript_path,JSON.stringify({type:'session_meta',payload:{id:'usage'}})+'\n'+event(50000))
  const req={hook_event_name:'PostModelRequest',session_id:'usage'}
  handle(home,{...req,transcript_path})
  const sparse={input_tokens:50000,output_tokens:123}
  handle(home,{...req,transcript_path,token_usage:sparse})
  handle(home,{...req,token_usage:sparse})
  const first=state(home,'usage')
  assert.equal(first.samples,1)
  assert.equal(first.steps,1)
  assert.deepEqual(first.usage,usage)
  fs.appendFileSync(transcript_path,event(100000))
  handle(home,{...req,transcript_path,token_usage:sparse})
  assert.equal(state(home,'usage').samples,2)
  handle(home,{...req,token_usage:{...sparse,cached_input_tokens:0}})
  assert.equal(state(home,'usage').samples,3)
  assert.equal(state(home,'usage').usage.cached_input_tokens,0)
})
