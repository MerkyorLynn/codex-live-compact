import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { temp } from '../scripts/helpers.js'
import { handle } from '../src/index.js'
import { project, wireGroups } from '../src/projection.js'
import { usableWindow } from '../src/session-policy.js'
import { state } from '../src/shadow.js'
import { recordUsage, sameModel } from '../src/telemetry.js'

const model = 'gpt-5.4'
const previous = {model:'previous',turn_id:'earlier',model_context_window:950000,model_auto_compact_token_limit:943718}
const a = {turnId:'earlier',requestId:'a'}
const b = {turnId:'now',requestId:'b'}
const tokenRow = (type,ids,usage)=>({type,payload:{...ids,...(type==='event_msg' && {type:'token_count'}),
  info:{last_token_usage:usage}}})
const checkpoint = result=>assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)

function fixture(t,format,size,ceiling) {
  const home = temp(t), session_id = 'order'
  for (const key of ['CODEX_LIVE_COMPACT_BILLING_MODE','CODEX_LIVE_COMPACT_USABLE_WINDOW','PENRO_PRESET']) {
    const old = process.env[key]
    delete process.env[key]
    t.after(()=>{ if (old!==undefined) process.env[key] = old })
  }
  const wide = ceiling===244800
  const limits = wide ? {model_context_window:258400} : {model_auto_compact_token_limit:65000}
  const settings = {model,model_context_window:261250,...limits}
  const counts = (input,output=13)=>format==='input' ? {input_tokens:input,output_tokens:output}
    : {prompt_tokens:input,completion_tokens:output}
  const report = {...b,model,token_usage:counts(ceiling-1)}
  const transcript_path = join(home,'sessions','rollout-order.jsonl')
  const append = row=>fs.appendFileSync(transcript_path,typeof row==='string' || Buffer.isBuffer(row) ? row : JSON.stringify(row)+'\n')
  const hook = (hook_event_name,fields)=>handle(home,{session_id,transcript_path,hook_event_name,...fields})
  const current = ()=>state(home,session_id)
  const length = ()=>fs.statSync(transcript_path).size
  function limitRows(kind) {
    if (kind!=='token_count') append({type:'turn_context',payload:{turn_id:'now',...limits}})
    if (kind!=='turn_context') append({type:'event_msg',payload:{type:'token_count',turn_id:'now',info:limits}})
  }
  const now = {role:'user',content:'now'}
  const send = (items,fields)=>project(home,session_id,format,items,{instance:'order',localUpstream:true,...fields})
  function urgent(wire=model) {
    const items = [{role:'assistant',content:''},now]
    const base = wireGroups(items,format).reduce((sum,g)=>sum+g.tokens,0)
    items[0].content = 'x'.repeat(4*(ceiling-1-base))
    const sent = send(items,{model:wire})
    const s = current()
    assert.equal(s.policy.cfg.usableWindow,ceiling)
    assert.equal(s.proxy.effectiveTokens,ceiling-1)
    assert.equal(s.proxy.authorization?.mode,'urgent')
    assert.match(sent.at(-1).content,/urgent/)
  }
  fs.writeFileSync(join(home,'config.toml'),'model_context_window='+(wide?1000000:275000))
  fs.mkdirSync(join(home,'sessions'))
  append({type:'session_meta',payload:{id:session_id,cwd:home}})
  if (size==='oversized') append({type:'response_item',payload:{text:'x'.repeat(320000)}})
  return {hook,append,current,counts,length,settings,report,limitRows,send,now,urgent}
}

test('matching partial rows can omit input and output without mixing IDs or overriding a live zero',t=>{
  const {append,hook,current} = fixture(t,'input','short',65000)
  const ids = {requestId:'q',responseId:'r'}
  append(tokenRow('token_count',{requestId:'q'},{cached_input_tokens:800,output_tokens:123}))
  append(tokenRow('token_count',{requestId:'q',responseId:'other'},{input_tokens:50000,output_tokens:999}))
  append(tokenRow('event_msg',{responseId:'r'},{input_tokens:50000,reasoning_output_tokens:50}))
  append(tokenRow('token_count',ids,{input_tokens:50000,output_tokens:0,cached_input_tokens:0}))
  hook('PostModelRequest',{...ids,token_usage:{input_tokens:50000,reasoning_tokens:0}})
  assert.deepEqual(current().usage,{input_tokens:50000,output_tokens:123,cached_input_tokens:800,reasoning_output_tokens:0})
  assert.equal(current().observedCacheReads,800)
})

test('rollout-only details for one request accumulate over multiple reads without another sample',t=>{
  const {append,hook,current} = fixture(t,'messages','short',65000)
  const ids = {response_id:'response'}
  append(tokenRow('event_msg',ids,{prompt_tokens:50000,completion_tokens:123,cached_tokens:40120}))
  hook('PreToolUse')
  append(tokenRow('token_count',ids,{prompt_tokens:50000,completion_tokens:0,reasoning_tokens:41}))
  hook('PreToolUse')
  const s = current()
  assert.deepEqual(s.usage,{input_tokens:50000,output_tokens:123,cached_input_tokens:40120,reasoning_output_tokens:41})
  assert.equal(s.observedCacheReads,40120)
  assert.equal(s.samples,1)
  assert.equal(s.steps,1)
})

test('a late breakdown read by the next live hook counts only toward the earlier sample',t=>{
  const {append,hook,current} = fixture(t,'input','short',244800)
  for (let i=0;i<3;i++) {
    const ids = {requestId:'q'+i,turnId:'turn'+i}
    const input_tokens = 50000+i
    hook('PostModelRequest',{...ids,model:'unlisted',token_usage:{input_tokens}})
    assert.equal(current().latest,input_tokens)
    assert.equal(current().usage.cached_input_tokens,0)
    append(tokenRow('event_msg',ids,{input_tokens,cached_input_tokens:40120+i}))
    append(tokenRow('event_msg',ids,{input_tokens,reasoning_output_tokens:41+i}))
  }
  hook('PreToolUse')
  const s = current()
  assert.equal(s.observedCacheReads,120363)
  assert.equal(s.usage.reasoning_output_tokens,43)
  assert.equal(s.policy.cfg.lambda,2)
  assert.equal(s.steps,3)
})

test('an older live retry cannot consume the new prompt’s unread row',t=>{
  const {hook,current,append,length,settings} = fixture(t,'input','short',65000)
  const old = {...a,model,token_usage:{input_tokens:1200}}
  hook('SessionStart',settings)
  hook('PostModelRequest',old)
  hook('UserPromptSubmit',{prompt:'go'})
  const boundary = length()
  append(tokenRow('token_count',b,{input_tokens:64999}))
  hook('PostModelRequest',old)
  assert.equal(current().rollout.offset,boundary)
  checkpoint(hook('PreToolUse'))
  assert.equal(current().latest,64999)
  assert.equal(current().steps,2)
})

test('an unconfirmed same-turn row stays available until a matching hook arrives',t=>{
  const {hook,current,append,length,settings} = fixture(t,'input','short',65000)
  hook('SessionStart',settings)
  const live = {...a,turnId:b.turnId,model,token_usage:{input_tokens:1200}}
  hook('PostModelRequest',live)
  const boundary = length()
  append(tokenRow('token_count',b,{input_tokens:64999}))
  hook('PreToolUse')
  assert.equal(current().rollout.offset,boundary)
  assert.equal(current().latest,1200)
  hook('PostModelRequest',live)
  assert.equal(current().rollout.offset,boundary)
  checkpoint(hook('PreToolUse',b))
  assert.equal(current().rollout.offset,length())
  assert.equal(current().latest,64999)
})

test('a model-only switch owns a later limit read by a hook without a model',t=>{
  const {hook,append,limitRows,current,report} = fixture(t,'input','short',65000)
  hook('SessionStart',previous)
  hook('PreToolUse',{model,turnId:'now'})
  append({type:'turn_context',payload:previous})
  limitRows('both')
  hook('PreToolUse',{turnId:'now'})
  assert.equal(current().model,model)
  assert.equal(usableWindow(current()),65000)
  checkpoint(hook('PostModelRequest',report))
})

test('a model announcement can advance beyond the last measured turn before a live report',t=>{
  const {hook,append,limitRows,current,report,counts} = fixture(t,'input','short',65000)
  hook('PostModelRequest',{...previous,...a,token_usage:counts(1200)})
  hook('PreToolUse',{model,turnId:b.turnId})
  append({type:'turn_context',payload:previous})
  limitRows('both')
  hook('PreToolUse')
  assert.equal(current().model,model)
  assert.equal(usableWindow(current()),65000)
  checkpoint(hook('PostModelRequest',report))
})

for (const ceiling of [244800,65000]) {
  for (const source of ['first prompt','matching rollout']) {
    test(source+' can tighten the same model’s startup ceiling to '+ceiling,t=>{
      const {hook,append,current,settings,report,urgent} = fixture(t,'input','short',ceiling)
      const startup = {model,model_context_window:950000,model_auto_compact_token_limit:943718}
      const early = source==='first prompt'
      hook('SessionStart',{...startup,...(early && {transcript_path:undefined})})
      if (early) append({type:'turn_context',payload:{...settings,turnId:b.turnId}})
      hook('UserPromptSubmit',{turnId:b.turnId,prompt:'go'})
      if (early) checkpoint(hook('PostModelRequest',report))
      else {
        assert.deepEqual(hook('PostModelRequest',report),{})
        append(tokenRow('event_msg',{...b,...settings},report.token_usage))
        checkpoint(hook('PreToolUse'))
      }
      append({type:'turn_context',payload:startup})
      hook('PreToolUse')
      assert.equal(usableWindow(current()),ceiling)
      assert.equal(current().steps,1)
      urgent()
    })
  }
}

test('correcting a later step replaces its growth estimate and recomputes the warning margin once',t=>{
  const {hook,current,settings,counts} = fixture(t,'input','short',65000)
  hook('SessionStart',settings)
  const post = (ids,n)=>hook('PostModelRequest',{...ids,model,token_usage:counts(n)})
  post(a,1000)
  post(b,1200)
  const before = current()
  checkpoint(post(b,42000))
  const s = current()
  assert.ok(s.brakingMargin>before.brakingMargin)
  assert.equal(s.policy.est.deltas.length,before.policy.est.deltas.length)
  assert.equal(s.policy.est.deltas.at(-1),12000)
  assert.equal(s.policy.est.intervalSteps,2)
  assert.equal(s.steps,2)
  assert.equal(s.samples,2)
  assert.equal(s.nodes.length,before.nodes.length)
  assert.deepEqual(post(b,1100),{})
  assert.equal(current().policy.est.deltas.at(-1),100)
  assert.equal(current().notices,1)
})

test('a tool preceding the next live report leaves its breakdown available without a prompt',t=>{
  const {hook,append,current,counts} = fixture(t,'input','short',244800)
  for (const [i,ids] of [a,b].entries()) {
    const usage = counts(50000+i)
    append(tokenRow('token_count',ids,{...usage,cached_input_tokens:40120+i,reasoning_tokens:41+i}))
    hook('PreToolUse',ids)
    hook('PostModelRequest',{...ids,token_usage:usage})
    assert.equal(current().usage.reasoning_output_tokens,41+i)
  }
  assert.equal(current().observedCacheReads,80241)
  assert.equal(current().steps,2)
})

test('a late row from another turn cannot preempt a live request without a prompt or path',t=>{
  const {hook,append,current,report,counts,settings} = fixture(t,'messages','short',65000)
  hook('PostModelRequest',{...settings,...report,transcript_path:undefined})
  append(tokenRow('event_msg',a,counts(75)))
  hook('PreToolUse',{...a,model:previous.model})
  assert.equal(current().model,model)
  assert.equal(current().latest,64999)
  hook('PostModelRequest',{...report,token_usage:counts(64998)})
  assert.equal(current().latest,64998)
  assert.equal(current().steps,1)
})

for (const source of ['ID only','rollout']) {
  test('a late '+source+' request without turn IDs cannot displace a newer live sample',t=>{
    const {hook,append,current,counts} = fixture(t,'messages','short',65000)
    const old = {responseId:'old'}, live = {requestId:'current'}
    const row = tokenRow('event_msg',old,counts(75))
    if (source==='rollout') append(row)
    hook('PostModelRequest',old)
    hook('PostModelRequest',{...live,token_usage:counts(64998),transcript_path:undefined})
    append(row)
    hook('PreToolUse',old)
    assert.equal(current().latest,64998)
    hook('PostModelRequest',{...live,token_usage:counts(64999)})
    assert.equal(current().latest,64999)
    assert.equal(current().samples,source==='rollout' ? 2 : 1)
    assert.equal(current().steps,current().samples)
  })
}

for (const when of ['together','after live','after rollout']) {
  test('request and response IDs learned '+when+' refer to one corrected sample',t=>{
    const {hook,append,current,counts,settings} = fixture(t,'input','short',65000)
    const req = {requestId:'q'}, res = {responseId:'r'}
    hook('SessionStart',settings)
    if (when==='after live') hook('PostModelRequest',{...req,token_usage:counts(49000)})
    if (when==='after rollout') {
      append(tokenRow('token_count',req,counts(49000)))
      hook('PreToolUse',req)
    }
    const usage = {...counts(50000),cached_tokens:40121,reasoning_tokens:42}
    append(tokenRow('event_msg',{...req,...res},usage))
    if (when==='together') hook('PostModelRequest',{...req,token_usage:counts(50000)})
    else hook('PreToolUse',req)
    hook('PostModelRequest',{...res,token_usage:{...counts(50001),cached_tokens:0,reasoning_tokens:1}})
    const s = current()
    assert.equal(s.samples,1)
    assert.equal(s.steps,1)
    assert.equal(s.latest,50001)
    assert.equal(s.observedCacheReads,40121)
    assert.equal(s.usage.reasoning_output_tokens,42)
  })
}

test('an old ID-only hook completing a partial row cannot switch the live model back',t=>{
  const {hook,append,current,settings,report} = fixture(t,'input','short',65000)
  const old = {...a,turnId:b.turnId,model:previous.model}
  const line = JSON.stringify(tokenRow('token_count',old,{input_tokens:75}))+'\n'
  append(line.slice(0,-6))
  hook('PostModelRequest',{...settings,...report})
  append(line.slice(-6))
  hook('PostModelRequest',old)
  assert.equal(current().model,model)
  assert.equal(usableWindow(current()),65000)
  assert.equal(current().latest,64999)
})

for (const first of ['rollout','live']) {
  test(first+' first keeps late limits and output when live usage supplies only input',t=>{
    const {hook,current,append} = fixture(t,'input','short',65000)
    const report = {...b,model,token_usage:{input_tokens:1200}}
    if (first==='live') hook('PostModelRequest',report)
    append(tokenRow('token_count',{...b,model,autoCompactLimit:65000},
      {input_tokens:1200,cached_input_tokens:400,output_tokens:100}))
    hook('PreToolUse')
    if (first==='rollout') hook('PostModelRequest',report)
    const s = current()
    assert.equal(usableWindow(s),65000)
    assert.equal(s.samples,1)
    assert.equal(s.steps,1)
    assert.equal(s.usage.output_tokens,100)
    assert.equal(s.observedCacheReads,400)
  })
}

for (const format of ['input','messages']) for (const size of ['short','oversized']) {
  for (const ceiling of [244800,65000]) {
    const name = format+' '+size+' '+ceiling
    for (const kind of ['turn_context','token_count','both']) {
      for (const first of ['prompt','unidentified tool','unidentified tool in the same turn']) {
        test(name+' keeps '+kind+' limits first seen on the '+first,t=>{
          const {hook,append,current,report,limitRows,urgent} = fixture(t,format,size,ceiling)
          const prompt = {model,turnId:b.turnId,prompt:'go'}
          hook('SessionStart',{...previous,transcript_path:undefined})
          if (first!=='prompt') hook('UserPromptSubmit',prompt)
          const turn_id = first.endsWith('same turn') ? b.turnId : previous.turn_id
          append({type:'turn_context',payload:{...previous,turn_id}})
          limitRows(kind)
          if (first==='prompt') hook('UserPromptSubmit',prompt)
          else hook('PreToolUse')
          assert.equal(current().model,model)
          assert.equal(usableWindow(current()),ceiling)
          checkpoint(hook('PostModelRequest',report))
          urgent()
        })
      }
      test(name+' assigns '+kind+' limits after an older model in the same read',t=>{
        const {hook,append,current,report,limitRows,urgent} = fixture(t,format,size,ceiling)
        hook('SessionStart',previous)
        append({type:'turn_context',payload:previous})
        limitRows(kind)
        const result = hook('PostModelRequest',report)
        assert.equal(current().model,model)
        assert.equal(usableWindow(current()),ceiling)
        checkpoint(result)
        urgent()
      })
      test(name+' switches '+kind+' limits with the previous proxy connected',t=>{
        const {hook,current,limitRows,send,now,urgent} = fixture(t,format,size,ceiling)
        hook('SessionStart',previous)
        send([now],{model:previous.model})
        limitRows(kind)
        hook('PreToolUse',{model,turn_id:'now'})
        const s = current()
        assert.equal(s.model,model)
        assert.equal(s.proxy.requestedModel,model)
        assert.equal(s.liveSettingsModel,undefined)
        assert.equal(usableWindow(s),ceiling)
        assert.equal(s.samples,undefined)
        urgent()
      })
    }
    for (const type of ['token_count','event_msg']) {
      test(name+' reads fresh '+type+' usage when the tool supplies the first path',t=>{
        const {hook,append,current,settings,counts,length} = fixture(t,format,size,ceiling)
        const noPath = {transcript_path:undefined}
        hook('SessionStart',{...settings,...noPath})
        hook('UserPromptSubmit',{turnId:b.turnId,prompt:'go',...noPath})
        append(tokenRow(type,{...a,model:previous.model},counts(75)))
        append(tokenRow(type,{...b,model},counts(ceiling-1)))
        checkpoint(hook('PreToolUse',{turnId:b.turnId}))
        assert.deepEqual(hook('PreToolUse',b),{})
        const s = current()
        assert.equal(s.rollout.offset,length())
        assert.equal(s.latest,ceiling-1)
        assert.equal(s.samples,1)
        assert.equal(s.steps,1)
      })
      for (const late of ['complete','partial without path']) {
        test(name+' ignores late '+late+' '+type+' A before correcting B',t=>{
          const {hook,append,current,settings,report,counts,length} = fixture(t,format,size,ceiling)
          const partial = late!=='complete'
          const line = JSON.stringify(tokenRow(type,a,counts(75)))+'\n'
          hook('SessionStart',settings)
          hook('UserPromptSubmit',{turnId:a.turnId,prompt:'old'})
          hook('PostModelRequest',a)
          hook('UserPromptSubmit',{turnId:b.turnId,prompt:'go'})
          if (partial) append(line.slice(0,-6))
          hook('PostModelRequest',{...report,token_usage:counts(ceiling-2),...(partial && {transcript_path:undefined})})
          append(partial ? line.slice(-6) : line)
          hook('PreToolUse',a)
          assert.equal(current().latest,ceiling-2)
          hook('PostModelRequest',report)
          const s = current()
          assert.equal(s.rollout.offset,length())
          assert.equal(s.latest,ceiling-1)
          assert.equal(s.usage.input_tokens,ceiling-1)
          assert.equal(s.samples,1)
          assert.equal(s.steps,1)
        })
      }
      test(name+' fences '+type+' when the first transcript path arrives on the prompt',t=>{
        const {hook,append,current,settings,report,length,urgent} = fixture(t,format,size,ceiling)
        append({type:'turn_context',payload:previous})
        append(tokenRow(type,previous,{input_tokens:75}))
        hook('SessionStart',{...settings,transcript_path:undefined})
        hook('UserPromptSubmit',{turn_id:'now',prompt:'go'})
        const s = current()
        assert.equal(s.rollout.offset,length())
        assert.equal(s.latest,undefined)
        assert.equal(s.model,model)
        assert.equal(usableWindow(s),ceiling)
        checkpoint(hook('PostModelRequest',report))
        urgent()
      })
      test(name+' rejects a partial '+type+' A on its own hook and accepts B corrections',t=>{
        const {hook,append,current,settings,report,counts,length} = fixture(t,format,size,ceiling)
        hook('SessionStart',settings)
        const offset = length()
        const line = JSON.stringify(tokenRow(type,a,{input_tokens:75}))+'\n'
        append(line.slice(0,-6))
        checkpoint(hook('PostModelRequest',report))
        assert.equal(current().rollout.offset,offset)
        append(line.slice(-6))
        hook('PreToolUse',a)
        assert.equal(current().latest,ceiling-1)
        assert.deepEqual(hook('PostModelRequest',report),{})
        assert.equal(current().usage.input_tokens,ceiling-1)
        hook('PostModelRequest',{...report,token_usage:counts(ceiling-2,14)})
        assert.equal(current().latest,ceiling-2)
        hook('PostModelRequest',report)
        const s = current()
        assert.equal(s.latest,ceiling-1)
        assert.equal(s.usage.input_tokens,ceiling-1)
        assert.equal(s.usage.output_tokens,13)
        assert.equal(s.samples,1)
        assert.equal(s.steps,1)
      })
      test(name+' applies a fresh '+type+' after the prompt without a tool request ID',t=>{
        const {hook,append,current,settings,counts,length} = fixture(t,format,size,ceiling)
        hook('SessionStart',settings)
        hook('PostModelRequest',{...a,model,token_usage:counts(1200)})
        hook('UserPromptSubmit',{turn_id:'now',prompt:'go'})
        append(tokenRow(type,b,{input_tokens:ceiling-1}))
        const result = hook('PreToolUse',{turn_id:'now'})
        const s = current()
        assert.equal(s.latest,ceiling-1)
        assert.equal(s.usage.input_tokens,ceiling-1)
        assert.equal(s.rollout.offset,length())
        checkpoint(result)
        hook('PreToolUse')
        assert.equal(current().samples,2)
        assert.equal(current().steps,2)
      })
      for (const change of ['rollout','live','rollout to live','tighter limit']) {
        test(name+' rechecks the first checkpoint on '+change+' correction with '+type,t=>{
          const {hook,current,settings,counts,append,urgent} = fixture(t,format,size,ceiling)
          const ids = type==='token_count' ? b : {turnId:b.turnId,responseId:'response'}
          const post = (input,limits)=>hook('PostModelRequest',{...ids,model,token_usage:counts(input),...limits})
          const read = input=>{
            append(tokenRow(type,ids,counts(input)))
            return hook('PreToolUse',ids)
          }
          const tighten = change==='tighter limit'
          hook('SessionStart',tighten ? {model} : settings)
          hook('UserPromptSubmit',{turnId:b.turnId,prompt:'go'})
          const first = change.startsWith('rollout') ? read(1200) : post(tighten ? ceiling-1 : 1200)
          assert.deepEqual(first,{})
          checkpoint(change==='rollout' ? read(ceiling-1) : post(ceiling-1,tighten ? settings : {}))
          assert.deepEqual(post(ceiling-1),{})
          const s = current()
          assert.equal(s.latest,ceiling-1)
          assert.equal(s.policy.cfg.usableWindow,ceiling)
          assert.equal(s.policy.est.prevLatest,ceiling-1)
          assert.equal(s.policy.est.intervalSteps,1)
          assert.equal(s.samples,1)
          assert.equal(s.steps,1)
          assert.equal(s.notices,1)
          urgent()
        })
      }
    }
  }
  for (const type of ['token_count','event_msg']) for (const style of ['camel','snake']) {
    for (const details of [true,false]) for (const pair of ['row','tool','late tool','late retry']) {
      const late = pair.startsWith('late')
      const title = late ? ' '+pair+' reconciles separate IDs' :
        pair==='tool' ? ' paired tool joins two response-only corrections' : ' corrects two samples'
      const label = [format,size,type,style].join(' ')+title+(details?' with':' without')+' breakdowns'
      for (const fold of late ? [false,true] : [false]) test(label+(fold?' after compaction':''),t=>{
        const {hook,current,counts,append} = fixture(t,format,size,244800)
        if (fold) hook('PostCompact')
        function request(i) {
          const req = style==='camel' ? {requestId:'q'+i} : {request_id:'q'+i}
          const res = style==='camel' ? {responseId:'r'+i} : {response_id:'r'+i}
          const ids = {...req,...res}
          const turnId = 'turn'+i
          hook('UserPromptSubmit',{turnId,model:'unlisted',prompt:'go'})
          const usage = {...counts(49999+i),...(details && {cached_input_tokens:40120+i,reasoning_output_tokens:41+i})}
          append(tokenRow(type,{turnId,...(pair==='row' ? ids : req)},usage))
          hook('PreToolUse',{turnId,...(late ? req : ids)})
          const live = {turnId,model:'unlisted',token_usage:counts(50000+i)}
          hook('PostModelRequest',{...live,...(pair==='row' ? ids : res)})
          if (pair==='late tool') hook('PreToolUse',{turnId,...ids})
          if (pair==='late retry') hook('PostModelRequest',{...live,...ids})
        }
        request(0)
        request(1)
        const s = current()
        assert.equal(s.latest,50001)
        assert.equal(s.samples,2)
        assert.equal(s.steps,2)
        assert.equal(s.policy.est.intervalSteps,2)
        assert.equal(s.policy.est.stageCalls,1)
        assert.equal(s.observedRequests,2)
        assert.equal(s.observedCacheReads,details ? 80241 : 0)
        assert.equal(s.usage.cached_input_tokens,details ? 40121 : 0)
        assert.equal(s.usage.reasoning_output_tokens,details ? 42 : 0)
        assert.equal(s.policy.cfg.lambda,2)
        if (fold) {
          assert.equal(s.policy.postFoldRemaining,6)
          for (let i=2;i<9;i++) {
            request(i)
            const {policy:p,nodes} = current()
            assert.equal(p.postFoldRemaining,Math.max(0,7-i))
            assert.equal(nodes.filter(n=>n.kind==='work').length,i+1)
            // Eight completed requests, each with 13 output tokens, less 8% summary.
            assert.equal(p.rentDone,i===8 ? 96 : 0,'rent on request '+(i+1))
          }
        }
      })
    }
    for (const order of ['complete','cache first','reasoning first','complete then sparse']) {
      test([format,size,type,style,order].join(' ')+' preserves matching breakdowns',t=>{
        const {hook,append,current,counts} = fixture(t,format,size,244800)
        for (let i=0;i<3;i++) {
          const ids = style==='camel' ? {requestId:'q'+i,responseId:'r'+i} : {request_id:'q'+i,response_id:'r'+i}
          const input = 50000+i
          const cache = {cached_input_tokens:40120+i}, reason = {reasoning_output_tokens:41+i}
          const both = {...cache,...reason}
          const rows = {complete:[both],'cache first':[cache,reason],'reasoning first':[reason,cache],
            'complete then sparse':[both,{}]}
          for (const fields of rows[order])
            append(tokenRow(type,ids,{input_tokens:input,output_tokens:123,...fields}))
          const report = {...ids,model:'unlisted',token_usage:counts(input,123)}
          hook('PostModelRequest',report)
          hook('PostModelRequest',report)
          const s = current()
          assert.deepEqual(s.usage,{input_tokens:input,output_tokens:123,...both})
          assert.equal(s.samples,i+1)
          assert.equal(s.observedRequests,i+1)
          assert.equal(s.steps,i+1)
        }
        assert.equal(current().observedCacheReads,120363)
        assert.equal(current().policy.cfg.lambda,2)
      })
    }
  }
}

const noPath = {transcript_path:undefined}
const prompt = {turnId:b.turnId,prompt:'go'}
function currentLimits(kind,fields) {
  const rows = []
  if (kind!=='token_count') rows.push({type:'turn_context',payload:fields})
  if (kind!=='turn_context') rows.push({type:'event_msg',payload:{type:'token_count',info:fields}})
  return rows.map(row=>JSON.stringify(row)+'\n').join('')
}

for (const format of ['input','messages']) for (const size of ['short','oversized']) {
  for (const ceiling of [244800,65000]) {
    const name = [format,size,ceiling].join(' ')
    for (const style of ['camel','snake']) {
      test(name+' late '+style+' pairing of A restores B before its retry',t=>{
        const {hook,current,counts,settings} = fixture(t,format,size,ceiling)
        const req = style==='camel' ? {requestId:'q'} : {request_id:'q'}
        const res = style==='camel' ? {responseId:'r'} : {response_id:'r'}
        const post = (ids,input,cache)=>hook('PostModelRequest',{...ids,model,turnId:b.turnId,
          token_usage:{...counts(input),cached_tokens:cache}})
        hook('SessionStart',{model})
        hook('UserPromptSubmit',{...prompt,model})
        post(req,1200,100)
        post(b,ceiling-1,800)
        const latest = current().hookSample
        post(res,1200,100)
        hook('PreToolUse',{...req,...res,turnId:b.turnId})
        assert.equal(current().latest,ceiling-1)
        assert.deepEqual(current().hookSample,latest)
        checkpoint(hook('PreToolUse',{...settings,turnId:b.turnId}))
        assert.deepEqual(post(b,ceiling-1,800),{})
        const s = current()
        assert.equal(s.samples,2)
        assert.equal(s.steps,2)
        assert.equal(s.observedRequests,2)
        assert.equal(s.observedCacheReads,900)
        assert.equal(s.usage.cached_input_tokens,800)
      })
    }

    for (const source of ['rollout','prior measurement','alias prompt']) {
      test(name+' first alias request retains limits from '+source,t=>{
        const {hook,append,settings,counts,current,urgent} = fixture(t,format,size,ceiling)
        const alias = 'work-alias'
        hook('SessionStart',source==='rollout' ? {model} : settings)
        if (source==='rollout') append(currentLimits('turn_context',{...settings,turnId:b.turnId}))
        if (source==='prior measurement') hook('PostModelRequest',{...a,model,token_usage:counts(1200)})
        hook('UserPromptSubmit',{...prompt,model:source==='alias prompt' ? alias : model})
        assert.equal(usableWindow(current()),ceiling)
        urgent(alias)
        assert.equal(current().ownerModel,model)
      })
    }

    for (const kind of ['turn_context','token_count','both']) {
      for (const key of ['requestId','responseId']) {
        test(name+' ID-only '+key+' preserves '+kind+' through a model switch',t=>{
          const {hook,append,current,counts,settings,urgent} = fixture(t,format,size,ceiling)
          const ids = {turnId:b.turnId,[key]:'fresh'}
          hook('PostModelRequest',{...previous,...a,token_usage:counts(1200)})
          append(currentLimits(kind,{...settings,turnId:b.turnId,model:key==='responseId' ? model : undefined}))
          hook('PostModelRequest',ids)
          checkpoint(hook('PostModelRequest',{...ids,model,token_usage:counts(ceiling-1)}))
          assert.equal(current().ownerModel,model)
          assert.equal(current().steps,2)
          urgent()
        })
      }

      for (const id of ['requestId','responseId','PostModelRequest']) {
        test(name+' fresh '+id+' switch adopts '+kind+' before the next measurement',t=>{
          const {hook,counts,current,limitRows,report,urgent} = fixture(t,format,size,ceiling)
          hook('PostModelRequest',{...previous,...a,token_usage:counts(1200)})
          limitRows(kind)
          const ids = id==='responseId' ? {turnId:b.turnId,responseId:'r'} : b
          hook(id==='PostModelRequest' ? id : 'PreToolUse',{model,...ids})
          assert.equal(current().ownerModel,model)
          assert.equal(usableWindow(current()),ceiling)
          checkpoint(hook('PostModelRequest',{...report,...ids}))
          urgent()
        })
      }

      test(name+' prompt learns the current model from '+kind,t=>{
        const {hook,append,current,settings,report,urgent} = fixture(t,format,size,ceiling)
        hook('SessionStart',{...previous,...noPath})
        append({type:'turn_context',payload:previous})
        append(currentLimits(kind,{...settings,turnId:b.turnId}))
        hook('UserPromptSubmit',prompt)
        assert.equal(current().model,model)
        assert.equal(usableWindow(current()),ceiling)
        checkpoint(hook('PostModelRequest',report))
        urgent()
      })

      test(name+' split '+kind+' keeps its exact start and authority across prompt and tool',t=>{
        const {hook,append,current,length,settings,report,urgent} = fixture(t,format,size,ceiling)
        hook('SessionStart',{...previous,model,...noPath})
        const boundary = length()
        const line = Buffer.from(currentLimits(kind,{...b,...settings,note:'文'}))
        const split = line.indexOf('文')+1
        append(line.subarray(0,split))
        hook('UserPromptSubmit',{...prompt,model})
        assert.equal(current().rollout.offset,boundary)
        append(line.subarray(split))
        hook('PreToolUse',b)
        assert.equal(current().rollout.offset,length())
        assert.equal(usableWindow(current()),ceiling)
        checkpoint(hook('PostModelRequest',report))
        urgent()
      })

      for (const turn of ['same turn','no turn']) {
        test(name+' live owner rejects '+turn+' older model before '+kind,t=>{
          const {hook,append,current,counts,limitRows,report,urgent} = fixture(t,format,size,ceiling)
          hook('SessionStart',previous)
          hook('UserPromptSubmit',{...prompt,model})
          hook('PostModelRequest',{...report,token_usage:counts(1200)})
          append({type:'turn_context',payload:{...previous,turn_id:turn==='same turn'?b.turnId:undefined}})
          limitRows(kind)
          hook('PreToolUse')
          assert.equal(current().model,model)
          assert.equal(usableWindow(current()),ceiling)
          checkpoint(hook('PostModelRequest',report))
          assert.equal(current().steps,1)
          urgent()
        })
      }
    }

    for (const type of ['token_count','event_msg']) {
      for (const timing of ['split','subsequent']) test(name+' unscoped startup model before '+timing+' '+type+' leaves the current turn in control',t=>{
        const {hook,append,current,settings,report,urgent} = fixture(t,format,size,ceiling)
        hook('SessionStart',{...previous,...noPath})
        append({type:'turn_context',payload:{...previous,turn_id:undefined}})
        const row = JSON.stringify(tokenRow(type,{...b,...settings},report.token_usage))+'\n'
        const split = timing==='subsequent' ? 0 : type==='event_msg' ? -1 : -6
        append(row.slice(0,split))
        hook('UserPromptSubmit',prompt)
        append(row.slice(split))
        checkpoint(hook('PreToolUse',{turnId:b.turnId}))
        assert.equal(current().ownerModel,model)
        assert.equal(current().latest,ceiling-1)
        urgent()
      })

      test(name+' delayed '+type+' supplies limits and details without undoing live input',t=>{
        const {hook,append,current,settings,counts,urgent} = fixture(t,format,size,ceiling)
        const response = {turnId:b.turnId,responseId:'r'}
        hook('SessionStart',{model})
        hook('UserPromptSubmit',prompt)
        hook('PostModelRequest',{...b,...response})
        append(JSON.stringify(tokenRow(type,{...b,...settings},
          {...counts(1200,75),cached_tokens:800,reasoning_tokens:7})))
        hook('PostModelRequest',{...b,model,token_usage:counts(1200)})
        hook('PostModelRequest',{...response,model,token_usage:counts(ceiling-1)})
        append('\n')
        checkpoint(hook('PreToolUse',{turnId:b.turnId}))
        assert.deepEqual(current().usage,{input_tokens:ceiling-1,output_tokens:13,
          cached_input_tokens:800,reasoning_output_tokens:7})
        assert.equal(current().samples,1)
        assert.equal(current().steps,1)
        urgent()
      })

      test(name+' first tool identifies the current model by matching '+type,t=>{
        const {hook,append,current,settings,counts,report,urgent} = fixture(t,format,size,ceiling)
        hook('SessionStart',{...previous,...noPath})
        hook('UserPromptSubmit',{...prompt,...noPath})
        append(tokenRow(type,{...a,...previous},counts(75)))
        append(tokenRow(type,{...b,...settings},report.token_usage))
        checkpoint(hook('PreToolUse',b))
        assert.equal(current().latest,ceiling-1)
        assert.equal(current().model,model)
        assert.equal(current().steps,1)
        urgent()
      })

      for (const part of ['complete','partial']) {
        test(name+' consecutive announcements reject '+part+' '+type+' A after live B',t=>{
          const {hook,append,current,settings,counts,report,length} = fixture(t,format,size,ceiling)
          const first = {requestId:a.requestId,turnId:b.turnId}
          const line = JSON.stringify(tokenRow(type,first,counts(75)))+'\n'
          hook('SessionStart',settings)
          hook('UserPromptSubmit',prompt)
          hook('PostModelRequest',first)
          hook('PreToolUse',b)
          const partial = part==='partial'
          if (partial) append(line.slice(0,-6))
          hook('PostModelRequest',{...report,token_usage:counts(1200),...(partial && noPath)})
          append(partial ? line.slice(-6) : line)
          hook('PreToolUse',first)
          assert.equal(current().latest,1200)
          checkpoint(hook('PostModelRequest',report))
          assert.equal(current().rollout.offset,length())
          assert.equal(current().latest,ceiling-1)
          assert.equal(current().samples,1)
          assert.equal(current().steps,1)
        })
      }

      test(name+' paired announcement links '+type+' request to response-only correction',t=>{
        const {hook,current,settings,counts,append,urgent} = fixture(t,format,size,ceiling)
        const response = {turnId:b.turnId,responseId:'r'}
        hook('SessionStart',settings)
        hook('UserPromptSubmit',prompt)
        hook('PostModelRequest',{...b,...response})
        append(tokenRow(type,b,counts(1200)))
        hook('PreToolUse',b)
        const correction = {...response,token_usage:counts(ceiling-1)}
        checkpoint(hook('PostModelRequest',correction))
        assert.deepEqual(hook('PostModelRequest',correction),{})
        assert.equal(current().latest,ceiling-1)
        assert.equal(current().samples,1)
        assert.equal(current().steps,1)
        urgent()
      })
    }
  }
}

test('a terminated limit survives a split followed by more than a tail of unrelated bytes',t=>{
  const {hook,append,current,length,settings} = fixture(t,'input','short',65000)
  hook('SessionStart',{...previous,model,...noPath})
  const offset = length()
  const line = currentLimits('turn_context',{...b,...settings})
  append(line.slice(0,-1))
  hook('UserPromptSubmit',{...prompt,model})
  assert.equal(current().rollout.offset,offset)
  assert.notEqual(usableWindow(current()),65000)
  append('\n')
  append({type:'response_item',payload:{text:'x'.repeat(320000)}})
  hook('PreToolUse',b)
  assert.equal(usableWindow(current()),65000)
  assert.equal(current().rollout.offset,length())
})

test('a late ID bridge cannot promote an earlier announcement past live B',t=>{
  const {hook,append,current,counts,settings,report} = fixture(t,'messages','short',65000)
  const first = {requestId:'q1',turnId:b.turnId}
  const response = {responseId:'r1',turnId:b.turnId}
  hook('SessionStart',settings)
  hook('PostModelRequest',first)
  hook('PostModelRequest',{...report,token_usage:counts(1200)})
  append(tokenRow('token_count',{...first,...response},counts(75)))
  hook('PostModelRequest',{...response,model:previous.model,token_usage:counts(75)})
  assert.equal(current().latest,1200)
  assert.equal(current().model,model)
  checkpoint(hook('PostModelRequest',report))
  assert.equal(current().steps,1)
  assert.equal(current().samples,1)
})

test('a conflicting delayed row only fills missing breakdowns on a live sample',t=>{
  const {hook,append,current} = fixture(t,'input','short',65000)
  hook('PostModelRequest',{...b,token_usage:{input_tokens:64999,cached_tokens:750,reasoning_tokens:7}})
  append(tokenRow('token_count',b,{input_tokens:1200,output_tokens:700,cached_tokens:1190,reasoning_tokens:60}))
  hook('PreToolUse',b)
  assert.deepEqual(current().usage,{input_tokens:64999,output_tokens:0,cached_input_tokens:750,reasoning_output_tokens:7})
  assert.equal(current().observedCacheReads,750)
})

for (const measured of [false,true]) {
  test('ID-only settings survive a tool and a pathless report after '+(measured?'live usage':'startup'),t=>{
    const {hook,append,current,report,counts,urgent} = fixture(t,'input','short',65000)
    if (measured) hook('PostModelRequest',{...previous,...a,token_usage:counts(1200)})
    else hook('SessionStart',previous)
    append(currentLimits('turn_context',{turnId:b.turnId,autoCompactLimit:65000}))
    hook('PostModelRequest',b)
    hook('PreToolUse',b)
    checkpoint(hook('PostModelRequest',{...report,...noPath}))
    assert.equal(usableWindow(current()),65000)
    urgent()
  })
}

test('an echoed alias keeps its canonical binding in either request direction',()=>{
  const alias = 'work-alias'
  for (const wire of [model,alias]) {
    const s = {model,ownerModel:model,modelAliases:{[alias]:model},configWindow:275000,
      reportedAutoCompactLimit:65000,autoCompactLimit:65000,proxy:{requestedModel:wire}}
    recordUsage(s,{input_tokens:1200},alias,undefined,undefined,undefined,wire)
    assert.ok(sameModel(model,alias,s.modelAliases))
    assert.equal(s.model,model)
    assert.equal(usableWindow(s),65000)
  }
})

test('direct usage keeps B current when a later response resolves to A',()=>{
  const s = {}, req = {requestId:'q'}, res = {responseId:'r'}
  const post = (ids,input,cache)=>recordUsage(s,input && {input_tokens:input,cached_input_tokens:cache},
    model,undefined,undefined,undefined,undefined,ids)
  post(req,1200,100)
  post(b,64999,800)
  post(res,1200,100)
  post({...req,...res})
  assert.equal(s.latest,64999)
  post(b,64999,800)
  assert.equal(s.samples,2)
  assert.equal(s.observedCacheReads,900)
})

test('a late pair removes overlapping cached tokens once and leaves the next request current',t=>{
  const {hook,current,counts} = fixture(t,'input','short',244800)
  const pair = {requestId:'q',responseId:'r'}
  hook('PostModelRequest',{requestId:'q',token_usage:{...counts(49999),cached_tokens:40120}})
  hook('PostModelRequest',{responseId:'r',token_usage:{...counts(50000),cached_tokens:40121}})
  hook('PostModelRequest',{...b,token_usage:{...counts(51000),cached_tokens:119}})
  hook('PreToolUse',pair)
  hook('PreToolUse',pair)
  const s = current()
  assert.equal(s.samples,2)
  assert.equal(s.steps,2)
  assert.equal(s.observedCacheReads,40240)
  assert.equal(s.usage.cached_input_tokens,119)
  assert.equal(s.latest,51000)
})

test('a paired announcement also links two direct reports without a transcript',t=>{
  const {hook,current,counts,settings} = fixture(t,'input','short',65000)
  const response = {responseId:'response',turnId:b.turnId}
  hook('SessionStart',{...settings,...noPath})
  hook('PostModelRequest',{...b,...response,...noPath})
  hook('PostModelRequest',{...b,...noPath,token_usage:counts(1200)})
  checkpoint(hook('PostModelRequest',{...response,...noPath,token_usage:counts(64999)}))
  assert.equal(current().steps,1)
  assert.equal(current().samples,1)
  assert.equal(current().nextSeq,1)
})

test('a live hook locks the startup model before the first transcript arrives',t=>{
  const {hook,current,append,settings,report,counts} = fixture(t,'input','short',65000)
  hook('SessionStart',{...settings,...noPath})
  hook('UserPromptSubmit',{...prompt,...noPath})
  hook('PostModelRequest',{...report,token_usage:counts(1200),...noPath})
  append({type:'turn_context',payload:{...previous,turn_id:b.turnId}})
  hook('PreToolUse',b)
  assert.equal(current().model,model)
  assert.equal(usableWindow(current()),65000)
  checkpoint(hook('PostModelRequest',report))
})

test('response-first linking preserves the sequence, both fingerprints and a single saved record',t=>{
  const {hook,current,counts} = fixture(t,'input','short',65000)
  const res = {response_id:'first-response'}
  hook('PostModelRequest',res)
  const seq = current().records[0].seq
  hook('PreToolUse',{...res,...b})
  assert.equal(current().records.length,1)
  hook('PostModelRequest',{...b,token_usage:{...counts(1200),cached_tokens:800}})
  hook('PostModelRequest',{...res,token_usage:counts(2400)})
  const s = current()
  assert.equal(s.records.length,1)
  assert.equal(s.records[0].seq,seq)
  assert.equal(s.samples,1)
  assert.equal(s.steps,1)
  assert.equal(s.latest,2400)
  assert.equal(s.observedCacheReads,800)
  assert.ok(!JSON.stringify(s).includes(res.response_id))
})

test('a matching model alone retains authority when the final LF arrives on the tool',t=>{
  const {hook,current,settings,append,length} = fixture(t,'input','short',65000)
  hook('SessionStart',{...previous,model,...noPath})
  const boundary = length()
  append(currentLimits('turn_context',settings).trimEnd()+'\r')
  hook('UserPromptSubmit',{model,prompt:'go'})
  assert.equal(current().rollout.offset,boundary)
  assert.notEqual(usableWindow(current()),65000)
  append('\n')
  hook('PreToolUse')
  assert.equal(current().rollout.offset,length())
  assert.equal(usableWindow(current()),65000)
})

test('a split first row can identify a new model before any hook names it',t=>{
  const {hook,current,settings,append,report} = fixture(t,'messages','short',65000)
  hook('SessionStart',{...previous,...noPath})
  const line = currentLimits('token_count',{...settings,...b})
  append(line.slice(0,-5))
  hook('UserPromptSubmit',prompt)
  append(line.slice(-5))
  hook('PreToolUse',b)
  assert.equal(current().model,model)
  assert.equal(usableWindow(current()),65000)
  checkpoint(hook('PostModelRequest',report))
})

test('a split new-prompt token row remains current after a live sample on the preceding prompt',t=>{
  const {hook,append,current,length,settings,counts,report} = fixture(t,'input','short',65000)
  hook('SessionStart',settings)
  hook('PostModelRequest',{...a,model,token_usage:counts(1200)})
  const boundary = length()
  const line = JSON.stringify(tokenRow('event_msg',{model,...b},report.token_usage))+'\n'
  append(line.slice(0,-4))
  hook('UserPromptSubmit',prompt)
  assert.equal(current().rollout.offset,boundary)
  append(line.slice(-4))
  checkpoint(hook('PreToolUse',b))
  assert.equal(current().rollout.offset,length())
  assert.equal(current().samples,2)
  assert.equal(current().steps,2)
})

test('multiple live samples keep the same owner until a non-equivalent selection',t=>{
  const {hook,current,append,settings,counts} = fixture(t,'input','short',65000)
  hook('SessionStart',previous)
  hook('UserPromptSubmit',{...prompt,...settings})
  for (let i=0;i<3;i++) {
    hook('PostModelRequest',{requestId:i,turnId:b.turnId,token_usage:counts(1200+i)})
    append({type:'turn_context',payload:{...previous,turn_id:i%2 ? b.turnId : undefined}})
    hook('PreToolUse')
    assert.equal(current().ownerModel,model)
    assert.equal(usableWindow(current()),65000)
  }
  hook('PreToolUse',{model:'next-model'})
  assert.equal(current().ownerModel,'next-model')
  assert.equal(current().reportedAutoCompactLimit,undefined)
  assert.equal(current().samples,3)
  assert.equal(current().steps,3)
})
