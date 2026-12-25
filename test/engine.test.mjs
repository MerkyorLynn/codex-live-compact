import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {temp} from '../scripts/helpers.js'
import {context} from '../src/context.js'
import {state} from '../src/shadow.js'
import {handle} from '../src/index.js'
import {readTelemetry} from '../src/telemetry.js'
import {archive} from '../src/ingress.js'
import {policy,decide,compacted,userTurn,observeRead} from '../src/session-policy.js'
import {computeFixedCompactionCost,resolvePriceRates,resolvePricingCliff,resolveCacheWriteMultiplier,
  SessionEstimators,resolvePreset} from '../src/penro-policy.js'
import {readTargets,failedCalls} from '../src/penro-read-targets.js'
import {readable,recoverBody} from '../src/penro-structure-view.js'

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
    assert.equal(s.policy.cfg.usableWindow,320000)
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
    ['unlisted',[10,1,50]]
  ]) assert.deepEqual(resolvePriceRates(model),rates,model)
  assert.equal(resolvePricingCliff('gpt-6-luna'),272000)
  const host={input:7,cacheRead:1,output:10}
  assert.deepEqual(resolvePriceRates('gpt-6.3-astra',undefined,host),[7,1,10])
  assert.deepEqual(resolvePriceRates('gpt-6.3-astra',[8,2,12],host),[8,2,12])
  assert.equal(policy({model:'deepseek-v4.1-flash-1214'}).cfg.lambda,2)
})
