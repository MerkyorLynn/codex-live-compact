import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { temp } from '../scripts/helpers.js'
import { applyHostConfig, readHostConfig } from '../src/config.js'
import { context } from '../src/context.js'
import { handle } from '../src/index.js'
import { isLocalEndpointUrl, resolveBillingRegime } from '../src/penro-rates.js'
import { disconnect, wireGroups } from '../src/projection.js'
import { createProxy, upstreamURL, usageObserver } from '../src/proxy.js'
import { policy, usableWindow } from '../src/session-policy.js'
import { state, vault } from '../src/shadow.js'

const answer = content=>({role:'assistant',content})
const now = {role:'user',content:'now'}
const limit = {model_auto_compact_token_limit:100000}
const cloud = 'https://example.org/v1'
const modeKey = 'CODEX_LIVE_COMPACT_BILLING_MODE'
const capKey = 'CODEX_LIVE_COMPACT_USABLE_WINDOW'
const model = 'gpt-5.4'
const measure = (wire,format)=>wireGroups(wire,format).reduce((n,g)=>n+g.tokens,0)
const historyAt = (tokens,format)=>[answer('x'.repeat(4*(tokens-measure([answer(''),now],format)))),now]

// Exercise both sides of the HTTP handler, including its request/response pairing,
// while keeping the upstream and downstream streams in this process.
function fixture(t,format) {
  const home = temp(t)
  for (const key of [modeKey,capKey,'PENRO_PRESET']) {
    const prev = process.env[key]
    delete process.env[key]
    t.after(()=>{ if (prev===undefined) delete process.env[key]; else process.env[key]=prev })
  }
  let sent, reply
  function request(url,options,respond) {
    const client = new EventEmitter()
    client.setTimeout = ()=>{}
    client.end = bytes=>{
      sent = JSON.parse(bytes)[format]
      if (reply instanceof PassThrough)
        return respond(Object.assign(reply,{statusCode:200,headers:{'content-type':reply.mime ?? 'text/event-stream'}}))
      const tokens = measure(sent,format)
      const usage = format==='input' ? {input_tokens:tokens} : {prompt_tokens:tokens}
      const stream = Array.isArray(reply)
      const body = stream ? reply.map(row=>'data: '+JSON.stringify(row)+'\n\n').join('')
        : JSON.stringify({model,usage,...(typeof reply==='function' ? reply(tokens) : reply)})
      const headers = {'content-type':stream?'text/event-stream':'application/json'}
      respond(Object.assign(Readable.from([Buffer.from(body)]),{statusCode:200,headers}))
    }
    return client
  }
  for (const transport of [http,https]) t.mock.method(transport,'request',request)
  function proxy(id,upstream='https://127.0.0.1/v1') {
    const server = createProxy({home,upstream,guard:'auto'})
    t.mock.method(server,'address',()=>({port:4567}))
    return async (items,settings={},response={})=>{
      reply = response
      const body = {model,model_context_window:258400,[format]:items,...settings}
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{
        method:'POST',url:format==='input'?'/v1/responses':'/v1/chat/completions',
        headers:{host:'127.0.0.1:4567',session_id:id}
      })
      const res = new PassThrough()
      res.writeHead = code=>{res.statusCode=code; res.emit('headers')}
      res.resume()
      const done = once(res,'finish')
      const streaming = response instanceof PassThrough && once(res,'headers')
      server.emit('request',req,res)
      if (streaming) {
        await streaming
        async function forward(bytes) {
          // Read synchronously inside the downstream write, before the proxy can continue.
          const received = new Promise(resolve=>res.once('data',chunk=>resolve({chunk,s:state(home,id)})))
          response.write(bytes)
          const {chunk,s} = await received
          assert.equal(chunk.toString(),bytes)
          return s
        }
        return {sent,s:state(home,id),forward,done}
      }
      await done
      assert.equal(res.statusCode,200)
      return {sent,s:state(home,id)}
    }
  }
  return {home,proxy}
}

function mcpCalls(home,id,args,env=process.env) {
  const call = (args,i)=>JSON.stringify({jsonrpc:'2.0',id:i,method:'tools/call',params:{
    name:'live_compact_context',_meta:{threadId:id},arguments:args
  }})
  const input = args.map(call).join('\n')+'\n'
  const server = join(process.cwd(),'src','mcp-server.js')
  const result = execFileSync(process.execPath,[server,home],{input,encoding:'utf8',env,cwd:home})
  return result.trim().split('\n').map(line=>JSON.parse(line).result)
}
function mcpReplace(home,id,s,env) {
  const edit = {action:'replace',source:'policy',start_id:s.proxy.nodes[0].id,text:'done'}
  return mcpCalls(home,id,[{action:'stats'},edit],env).map(result=>JSON.parse(result.content[0].text))
}

const runtimes = ['ollama','vllm','lmstudio','llamacpp','llama-server','sglang','mlx','localai']
test('local runtime names match only complete service labels on either transport',()=>{
  for (const scheme of ['http','https']) for (const name of runtimes) {
    for (const suffix of ['','.local','.internal','.lan']) {
      const url = scheme+'://'+name.toUpperCase()+suffix+':9090/v1'
      assert.equal(isLocalEndpointUrl(url),true,url)
      assert.equal(resolveBillingRegime({model,baseUrl:url}),'local')
      assert.equal(resolveBillingRegime({model,baseUrl:url,billingMode:'metered'}),'known_cloud')
      assert.equal(upstreamURL(url).protocol,scheme+':')
    }
    for (const host of [name+'.example.org','not-'+name,'example.org/'+name]) {
      const url = scheme+'://'+host
      assert.equal(isLocalEndpointUrl(url),false,url)
      if (scheme==='http') assert.throws(()=>upstreamURL(url))
    }
  }
})

test('SSE consumes a split BOM only at stream start and a split CRLF only once',()=>{
  const observer = usageObserver(true)
  const frame = Buffer.from('\uFEFFdata: {"usage":{"input_tokens":42}}\r')
  for (const byte of frame) assert.equal(observer.push(Buffer.of(byte)),undefined)
  assert.equal(observer.push(Buffer.from('\n')),undefined)
  const sample = observer.push(Buffer.from('\r'))
  assert.equal(sample.usage.input_tokens,42)
  assert.equal(observer.push(Buffer.from('\n\uFEFFdata: {"usage":{"input_tokens":99}}\r\r')),sample)
})

for (const [source,raw,ceiling] of [
  ['window',1000000,244800],['hook',275000,65000],['home',275000,65000],['project',275000,65000]
]) {
  test('stale rollout header cannot raise the current '+source+' ceiling for hook or proxy',async t=>{
    const {home,proxy} = fixture(t,'input')
    const cwd = join(home,'project'), transcript_path = join(home,'sessions','rollout-'+source+'.jsonl')
    fs.mkdirSync(join(home,'sessions'))
    fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
    const cap = 'model_auto_compact_token_limit=65000'
    const trust = '[projects.'+JSON.stringify(cwd)+']\ntrust_level="trusted"'
    fs.writeFileSync(join(home,'config.toml'),'model_context_window='+raw+'\n'+(source==='home'?cap:trust))
    if (source==='project') fs.writeFileSync(join(cwd,'.codex','config.toml'),cap)
    const payload = {id:source,cwd,model_context_window:950000,model_auto_compact_token_limit:raw===1000000?943718:245000}
    fs.writeFileSync(transcript_path,JSON.stringify({type:'session_meta',payload})+'\n')
    const hook = handle(home,{session_id:source,transcript_path,hook_event_name:'PostModelRequest',
      model_context_window:source==='window'?258400:261250,token_usage:{input_tokens:ceiling-1},
      ...(source==='hook' && {model_auto_compact_token_limit:65000})})
    assert.equal(usableWindow(state(home,source)),ceiling)
    assert.match(hook.hookSpecificOutput.additionalContext,/checkpoint/)
    handle(home,{session_id:source,transcript_path,hook_event_name:'PreToolUse'})
    const {sent,s} = await proxy(source)(historyAt(ceiling-1,'input'),{model_context_window:undefined})
    assert.equal(s.policy.cfg.usableWindow,ceiling)
    assert.equal(s.proxy.effectiveTokens,ceiling-1)
    assert.match(sent.at(-1).content,/urgent/)
    handle(home,{session_id:source,transcript_path,hook_event_name:'PostModelRequest'})
    assert.equal(usableWindow(state(home,source)),ceiling)
  })
}

for (const format of ['input','messages']) for (const size of ['short','oversized']) {
  for (const [source,ceiling] of [['project',65000],['window',244800],['hook',65000]]) {
    for (const rows of source==='project' ? ['header'] : ['turn_context','token_count','both']) {
      test(format+' retains '+source+' settings across omitted fields in a '+size+' rollout with '+rows,async t=>{
        const {home,proxy} = fixture(t,format)
        const cwd = join(home,'project'), session_id = 'precedence'
        const transcript_path = join(home,'sessions','rollout-'+session_id+'.jsonl')
        const wide = source==='window'
        const stale = {model_context_window:wide?950000:261250,model_auto_compact_token_limit:wide?943718:245000}
        const live = {cwd:source==='project'?cwd:home,model_context_window:wide?258400:261250}
        if (source==='hook') live.model_auto_compact_token_limit = 65000
        fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
        fs.writeFileSync(join(home,'config.toml'),[
          'model_context_window='+(wide?1000000:275000),
          'model_auto_compact_token_limit='+stale.model_auto_compact_token_limit,
          '[projects.'+JSON.stringify(cwd)+']','trust_level="trusted"'
        ].join('\n'))
        fs.writeFileSync(join(cwd,'.codex','config.toml'),'model_auto_compact_token_limit=65000')
        fs.mkdirSync(join(home,'sessions'))
        const rollout = [{type:'session_meta',payload:{id:session_id,cwd:home,...stale}}]
        if (size==='oversized') rollout.push({type:'response_item',payload:{text:'x'.repeat(280000)}})
        if (rows==='turn_context' || rows==='both') rollout.push({type:'turn_context',payload:stale})
        if (rows==='token_count' || rows==='both') rollout.push({type:'event_msg',payload:{
          type:'token_count',info:{...stale,last_token_usage:{input_tokens:75}}
        }})
        fs.writeFileSync(transcript_path,rollout.map(row=>JSON.stringify(row)).join('\n')+'\n')
        const hook = (hook_event_name,fields)=>handle(home,{session_id,transcript_path,hook_event_name,...fields})
        hook('SessionStart',live)
        if (rows!=='header') hook('PreToolUse',live)
        assert.equal(usableWindow(state(home,session_id)),ceiling)
        const result = hook('PostModelRequest',{model,token_usage:{input_tokens:ceiling-1}})
        const current = state(home,session_id)
        assert.equal(usableWindow(current),ceiling)
        assert.equal(current.configCwd,live.cwd)
        assert.equal(current.latest,ceiling-1)
        assert.match(result.hookSpecificOutput.additionalContext,/checkpoint/)
        const {sent,s} = await proxy(session_id)(historyAt(ceiling-1,format),{model_context_window:undefined})
        assert.equal(s.policy.cfg.usableWindow,ceiling)
        assert.equal(s.proxy.effectiveTokens,ceiling-1)
        assert.equal(s.proxy.authorization.mode,'urgent')
        assert.match(sent.at(-1).content,/urgent/)
      })
    }
  }
}

function telemetryFixture(t,format,size,ceiling) {
  const {home,proxy} = fixture(t,format)
  const session_id = 'telemetry', transcript_path = join(home,'sessions','rollout-telemetry.jsonl')
  fs.mkdirSync(join(home,'sessions'))
  const append = (type,payload)=>fs.appendFileSync(transcript_path,JSON.stringify({type,payload})+'\n')
  const hook = (hook_event_name,fields)=>handle(home,{session_id,transcript_path,hook_event_name,...fields})
  const current = ()=>state(home,session_id)
  const send = proxy(session_id)
  async function urgent() {
    const {s,sent} = await send(historyAt(ceiling-1,format),{model_context_window:undefined})
    assert.equal(s.policy.cfg.usableWindow,ceiling)
    assert.equal(s.proxy.effectiveTokens,ceiling-1)
    assert.equal(s.proxy.authorization?.mode,'urgent')
    assert.match(sent.at(-1).content,/urgent/)
  }
  fs.writeFileSync(join(home,'config.toml'),'model_context_window='+(ceiling===244800?1000000:275000))
  append('session_meta',{id:session_id,cwd:home})
  if (size==='oversized') append('response_item',{text:'x'.repeat(320000)})
  return {home,session_id,transcript_path,append,hook,current,send,urgent,proxy}
}

for (const format of ['input','messages']) for (const size of ['short','oversized']) {
  for (const ceiling of [244800,65000]) {
    const wide = ceiling===244800
    const name = format+' '+size+' '+ceiling
    const live = wide ? {model_context_window:258400} : {model_auto_compact_token_limit:65000}
    const token_usage = format==='input' ? {input_tokens:ceiling-1} : {prompt_tokens:ceiling-1}
    test(name+' repeated canonical prompt keeps the first alias request urgent',async t=>{
      const {hook,send} = telemetryFixture(t,format,size,ceiling)
      hook('SessionStart',{model,...live})
      hook('UserPromptSubmit',{model,turnId:'now',prompt:'go'})
      const stream = new PassThrough()
      const {sent,s,done} = await send(historyAt(ceiling-1,format),
        {model:'work-alias',model_context_window:undefined,stream:true},stream)
      stream.end('data: [DONE]\n\n')
      await done
      assert.equal(s.ownerModel,model)
      assert.equal(usableWindow(s),ceiling)
      assert.equal(s.proxy.authorization?.mode,'urgent')
      assert.match(sent.at(-1).content,/urgent/)
    })

    for (const rows of ['turn_context','token_count','both']) {
      test(name+' switches model with appended '+rows,async t=>{
        const {append,hook,current,urgent} = telemetryFixture(t,format,size,ceiling)
        hook('SessionStart')
        hook('PostModelRequest',{model:'previous',request_id:'first',token_usage:{input_tokens:1400},
          model_context_window:wide?950000:261250,model_auto_compact_token_limit:wide?943718:245000})
        const prior = current()
        assert.equal(usableWindow(prior),wide?900000:245000)
        if (rows!=='token_count') append('turn_context',{model,...live})
        if (rows!=='turn_context') append('event_msg',{type:'token_count',info:{model,...live,
          last_token_usage:{input_tokens:ceiling-1},total_token_usage:{input_tokens:ceiling+1399}}})
        const result = hook('PostModelRequest',{model,request_id:'second',token_usage})
        const s = current()
        assert.ok(s.rollout.offset>prior.rollout.offset)
        assert.equal(s.model,model)
        assert.equal(s.latest,ceiling-1)
        assert.equal(usableWindow(s),ceiling)
        assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
        await urgent()
      })
    }
    for (const phase of ['SessionStart','disconnect']) for (const type of ['token_count','event_msg']) {
      test(name+' prefers live usage after '+phase+' over stale '+type+' on first report and retry',async t=>{
        const {home,session_id,append,hook,current,send,urgent} = telemetryFixture(t,format,size,ceiling)
        const stale = {input_tokens:75}
        append(type,{...(type==='event_msg' && {type:'token_count'}),
          info:{last_token_usage:stale,total_token_usage:stale}})
        hook('SessionStart',{model_context_window:261250,...live})
        if (phase==='disconnect') {
          const {s} = await send([now],{model_context_window:undefined})
          hook('UserPromptSubmit',{prompt:'next'})
          assert.ok(current().rollout.offset>0)
          disconnect(home,session_id,s.proxy.instance)
        }
        const before = current(), report = {request_id:'same',token_usage}
        const result = hook('PostModelRequest',report)
        const first = current()
        assert.equal(first.latest,ceiling-1)
        assert.equal(usableWindow(first),ceiling)
        assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
        assert.deepEqual(hook('PostModelRequest',report),{})
        hook('PreToolUse')
        const retry = current()
        assert.equal(retry.latest,ceiling-1)
        assert.equal(retry.usage.input_tokens,ceiling-1)
        assert.equal(retry.samples,(before.samples || 0)+1)
        assert.equal(retry.steps,(before.steps || 0)+1)
        await urgent()
      })
    }
  }
}

for (const format of ['input','messages']) for (const size of ['short','oversized']) {
  for (const ceiling of [244800,65000]) {
    const wide = ceiling===244800
    const name = format+' '+size+' '+ceiling
    const previous = {model:'previous',model_context_window:wide?950000:261250,
      model_auto_compact_token_limit:wide?943718:245000}
    const limits = wide ? {model_context_window:258400} : {model_auto_compact_token_limit:65000}
    const token_usage = format==='input' ? {input_tokens:ceiling-1} : {prompt_tokens:ceiling-1}
    const report = {model,turn_id:'now',request_id:'current',token_usage}

    for (const rows of ['turn_context','token_count','both']) for (const early of [true,false]) {
      const order = early ? 'after a model-only hook' : 'on the switching report'
      test(name+' accepts limit-only '+rows+' '+order,async t=>{
        const {append,hook,current,urgent} = telemetryFixture(t,format,size,ceiling)
        hook('SessionStart',previous)
        assert.equal(usableWindow(current()),wide?900000:245000)
        assert.equal(current().liveSettingsModel,previous.model)
        if (early) {
          hook('PreToolUse',{model})
          const switched = current()
          assert.equal(switched.model,model)
          assert.equal(switched.window,undefined)
          assert.equal(switched.reportedAutoCompactLimit,undefined)
        }
        if (rows!=='token_count') append('turn_context',limits)
        if (rows!=='turn_context') append('event_msg',{type:'token_count',info:limits})
        if (early) {
          hook('PreToolUse')
          assert.equal(usableWindow(current()),ceiling)
        }
        const result = hook('PostModelRequest',report)
        assert.equal(usableWindow(current()),ceiling)
        assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
        await urgent()
      })
    }

    for (const type of ['token_count','event_msg']) {
      const rowType = type==='event_msg' ? {type:'token_count'} : {}
      const stale = {...rowType,turn_id:'earlier',info:{last_token_usage:{input_tokens:75}}}
      const settings = {model,model_context_window:261250,...limits}
      test(name+' fences pre-SessionStart '+type+' settings through the first prompt',async t=>{
        const {transcript_path,append,hook,current,urgent} = telemetryFixture(t,format,size,ceiling)
        append('turn_context',previous)
        append(type,{...stale,model:previous.model,info:{...previous,...stale.info}})
        hook('SessionStart',settings)
        assert.equal(current().rollout.offset,fs.statSync(transcript_path).size)
        hook('UserPromptSubmit',{turn_id:'now',prompt:'next'})
        const s = current()
        assert.equal(s.model,model)
        assert.equal(usableWindow(s),ceiling)
        assert.equal(s.latest,undefined)
        const result = hook('PostModelRequest',report)
        assert.equal(usableWindow(current()),ceiling)
        assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
        await urgent()
      })

      for (const phase of ['PostModelRequest','PreToolUse','partial','delayed','old model']) {
        test(name+' keeps live usage over stale '+type+' with '+phase+' and retry',async t=>{
          const {transcript_path,hook,current,urgent} = telemetryFixture(t,format,size,ceiling)
          hook('SessionStart',settings)
          const payload = phase==='old model' ? {...stale,info:{...previous,...stale.info}} : stale
          const row = JSON.stringify({type,payload})+'\n'
          if (phase==='partial') fs.appendFileSync(transcript_path,row.slice(0,-5))
          if (phase==='PostModelRequest' || phase==='PreToolUse') {
            fs.appendFileSync(transcript_path,row)
            hook(phase,{model,turn_id:report.turn_id,request_id:report.request_id})
            assert.equal(current().hookRequests,undefined)
            assert.equal(current().hookSample?.request,undefined)
          }
          const before = current()
          const result = hook('PostModelRequest',report)
          assert.equal(current().latest,ceiling-1)
          assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
          if (phase==='partial') fs.appendFileSync(transcript_path,row.slice(-5))
          if (phase==='delayed' || phase==='old model') fs.appendFileSync(transcript_path,row)
          hook('PreToolUse',{turn_id:report.turn_id})
          assert.equal(current().latest,ceiling-1)
          assert.equal(current().model,model)
          assert.equal(usableWindow(current()),ceiling)
          assert.deepEqual(hook('PostModelRequest',report),{})
          const s = current()
          assert.equal(s.usage.input_tokens,ceiling-1)
          assert.equal(s.samples,(before.samples || 0)+1)
          assert.equal(s.steps,(before.steps || 0)+1)
          await urgent()
        })
      }
    }
  }
}

test('a resolved alias retains its limits through disconnect and releases them on a different target',async t=>{
  const {hook,send,home,session_id,current} = telemetryFixture(t,'input','short',65000)
  const alias = {model:'work-alias',model_context_window:undefined}
  hook('UserPromptSubmit',{...alias,prompt:'go',model_auto_compact_token_limit:65000})
  const first = await send([now],alias,{model})
  disconnect(home,session_id,first.s.proxy.instance)
  hook('PreToolUse')
  hook('PreToolUse',alias)
  assert.equal(current().model,model)
  assert.equal(usableWindow(current()),65000)
  const next = await send([now],alias,{model:'other-target'})
  assert.equal(next.s.model,'other-target')
  assert.equal(next.s.reportedAutoCompactLimit,undefined)
  assert.equal(usableWindow(next.s),247500)
})

const qwen = 'qwen3-235b-a22b'
const switchUsage = (format,tokens,cache=0)=>format==='input' ? {input_tokens:tokens,cached_input_tokens:cache}
  : {prompt_tokens:tokens,prompt_tokens_details:{cached_tokens:cache}}

for (const source of ['PostModelRequest','turn_context']) {
  test(source+' alone confirms a native model and prevents later alias guesses in either direction',t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',65000)
    hook('SessionStart',{model,model_auto_compact_token_limit:65000})
    hook('UserPromptSubmit',{model:qwen,turn_id:'new',prompt:'go',model_auto_compact_token_limit:88000})
    if (source==='turn_context') {
      append('turn_context',{model:qwen,turn_id:'new'})
      hook('PreToolUse',{turn_id:'new'})
    } else {
      hook('PostModelRequest',{model:qwen,turn_id:'new',token_usage:{input_tokens:1200}})
    }
    const confirmed = current()
    assert.equal(confirmed.ownerModel,qwen)
    assert.equal(confirmed.provisionalAlias,undefined)
    assert.equal(usableWindow(confirmed),88000)

    hook('SessionStart',{source:'resume',model})
    assert.equal(usableWindow(current()),247500)
    hook('PostModelRequest',{model,model_auto_compact_token_limit:65000,token_usage:{input_tokens:1300}})
    const name = 'provider/'+qwen.toUpperCase()
    hook('UserPromptSubmit',{model:name,turn_id:'return',prompt:'return'})
    const selected = current()
    assert.equal(selected.ownerModel,name)
    assert.equal(selected.provisionalAlias,undefined)
    assert.equal(usableWindow(selected),247500)
    append('turn_context',{model:qwen,turn_id:'return'})
    hook('PreToolUse',{turn_id:'return'})
    assert.equal(current().ownerModel,name)
  })
}

for (const format of ['input','messages']) for (const start of [model,qwen]) {
  const next = start===model ? qwen : model
  for (const zero of [false,true]) for (const withId of [false,true]) for (const timing of ['before','after']) {
    const name = [format,zero?'zero':'ordinary',withId?'request':'turn',timing,'prompt'].join(' ')
    test(name+' transcript-only switch to '+next,t=>{
      const {hook,append,current} = telemetryFixture(t,format,'short',65000)
      const cap = {model_auto_compact_token_limit:65000}
      const settings = {model:start,model_context_window:261250,...(start===model && cap)}
      hook('SessionStart',settings)
      hook('UserPromptSubmit',{model:start,turn_id:'old',prompt:'start'})
      append('turn_context',{...settings,turn_id:'old'})
      hook('PostModelRequest',{model:start,turn_id:'old',request_id:'old',token_usage:switchUsage(format,1200,100),
        ...(zero && {cost:{input:0,output:0}})})
      const old = current()
      assert.equal(old.policy.cfg.regime,zero ? 'local' : start===model ? 'known_cloud' : 'unlisted_cloud')
      assert.equal(old.observedCacheReads,100)
      assert.equal(usableWindow(old),start===model ? 65000 : 247500)

      const row = {model:next,turn_id:'new',...(withId && {request_id:'new-1'}),...(next===model && cap)}
      if (timing==='before') append('turn_context',row)
      hook('UserPromptSubmit',{turn_id:'new',prompt:'continue'})
      if (timing==='after') append('turn_context',row)
      for (let n=1;n<=3;n++) {
        const tokens = n===3 ? 64999 : 1400+n
        const result = hook('PostModelRequest',{turn_id:'new',request_id:'new-'+n,token_usage:switchUsage(format,tokens)})
        const s = current()
        assert.equal(s.model,next)
        assert.equal(s.ownerModel,next)
        assert.equal(s.provisionalAlias,undefined)
        assert.equal(s.cost,undefined)
        assert.equal(s.window,undefined)
        assert.equal(s.latest,tokens)
        assert.equal(s.observedRequests,n)
        assert.equal(s.observedCacheReads,0)
        assert.equal(s.policy.cfg.regime,next===model ? 'known_cloud' : 'unlisted_cloud')
        assert.deepEqual(s.policy.cfg.rates,next===model ? [2.5,0.25,15] : [1,0.05,5])
        assert.equal(s.policy.cfg.usableWindow,next===model ? 65000 : 247500)
        assert.equal(/checkpoint/.test(result.hookSpecificOutput?.additionalContext ?? ''),next===model && n===3)
      }
      assert.equal(current().policy.cfg.lambda,next===model ? 1 : 3)
    })
  }
}

for (const type of ['event_msg','token_count']) for (const withIds of [false,true]) {
  for (const start of [model,qwen]) for (const path of ['PreToolUse','PostModelRequest','then direct','direct','explicit']) {
    const next = start===model ? qwen : model
    const name = [type,withIds?'identified':'anonymous','rollout switch',path,'to',next].join(' ')
    test(name,t=>{
      const {hook,append,current} = telemetryFixture(t,'input','short',65000)
      const settings = m=>({model:m,...(m===model && {model_auto_compact_token_limit:65000})})
      const usage = (n,cache=0)=>({...switchUsage('input',n,cache),output_tokens:31,reasoning_output_tokens:4})
      const count = (ids,last_token_usage)=>append(type,{type:'token_count',...(withIds && ids),info:{last_token_usage}})
      const tool = ({turn_id,request_id})=>hook('PreToolUse',{turn_id,...(withIds && {request_id}),
        tool_name:'Read',tool_input:{path:'README.md'}})
      const old = {turn_id:'old',request_id:'old-1'}
      hook('SessionStart',settings(start))
      hook('UserPromptSubmit',{turn_id:'old',model:start,prompt:'start'})
      append('turn_context',{turn_id:'old',...settings(start)})
      count(old,usage(1200,100))
      tool(old)
      assert.equal(current().observedCacheReads,100)

      const named = path==='explicit' ? {model:next} : {}
      hook('UserPromptSubmit',{turn_id:'new',prompt:'continue',...named})
      append('turn_context',{turn_id:'new',...settings(next)})
      for (let n=1;n<=3;n++) {
        const ids = {turn_id:'new',request_id:'new-'+n}
        const tokens = n===3 ? 64999 : 1400+n
        const direct = path==='direct' || (path==='then direct' && n>1)
        if (path!=='then direct' || n===1) count(ids,usage(tokens))
        const result = path==='PreToolUse' || (path==='then direct' && n===1) ? tool(ids) :
          hook('PostModelRequest',{...ids,...named,...(direct && {token_usage:usage(tokens)})})
        const s = current()
        assert.equal(s.model,next)
        assert.equal(s.ownerModel,next)
        assert.equal(s.provisionalAlias,undefined)
        assert.equal(s.latest,tokens)
        assert.equal(s.observedRequests,n)
        assert.equal(s.observedCacheReads,0)
        assert.equal(s.policy.cfg.regime,next===model ? 'known_cloud' : 'unlisted_cloud')
        assert.deepEqual(s.policy.cfg.rates,next===model ? [2.5,0.25,15] : [1,0.05,5])
        assert.equal(s.policy.cfg.usableWindow,next===model ? 65000 : 247500)
        if (path==='PreToolUse') assert.equal(result.hookSpecificOutput?.additionalContext,undefined)
        else assert.equal(/checkpoint/.test(result.hookSpecificOutput?.additionalContext ?? ''),next===model && n===3)
      }
      assert.equal(current().policy.cfg.lambda,next===model ? 1 : 3)
      if (path==='PreToolUse') {
        const prompt = hook('UserPromptSubmit',{turn_id:'following',prompt:'continue'})
        assert.equal(/checkpoint/.test(prompt.hookSpecificOutput?.additionalContext ?? ''),next===model)
      }
    })
  }
}

function nativeSwitchFixture(t,start,ceiling,limits,zero=false) {
  const f = telemetryFixture(t,'input','short',ceiling)
  const old = {model:start,...limits}
  f.hook('SessionStart',old)
  f.hook('UserPromptSubmit',{turn_id:'old',model:start,prompt:'start'})
  f.append('turn_context',{turn_id:'old',...old})
  f.hook('PostModelRequest',{model:start,turn_id:'old',requestId:'old',token_usage:switchUsage('input',1200,100),
    ...(zero && {cost:{input:0,output:0}})})
  assert.equal(f.current().observedCacheReads,100)
  return f
}

for (const type of ['event_msg','token_count']) {
  for (const ceiling of [65000,244800]) for (const identified of [false,true]) {
    const wide = ceiling===244800
    const old = wide ? {model_context_window:950000} : {model_auto_compact_token_limit:200000}
    const limits = wide ? {model_context_window:258400} : {model_auto_compact_token_limit:65000}
    for (const [start,next,early] of [[model,qwen,true],[model,qwen,false],[qwen,model,false],[model,model,false]]) {
      const name = [type,ceiling,identified?'request':'turn',start,'to',next].join(' ')
      test(name+(early?' keeps pre-prompt limits on confirmation':' applies limits on ID-only rollout'),t=>{
        const {hook,append,current} = nativeSwitchFixture(t,start,ceiling,old)
        const ids = {turn_id:'new',requestId:'new-1'}
        const declare = ()=>append('turn_context',{model:next,...(identified ? ids : {turn_id:'new'}),...limits})
        if (early) declare()
        hook('UserPromptSubmit',{turn_id:'new',model:next,prompt:'continue'})
        if (!early) declare()
        append(type,{type:'token_count',...ids,info:{last_token_usage:switchUsage('input',ceiling-1)}})
        const result = hook('PostModelRequest',{...ids,...(early && {model:next})})
        const s = current()
        assert.equal(s.ownerModel,next)
        assert.equal(s.latest,ceiling-1)
        assert.equal(s.records.some(r=>r.pendingLimits),false)
        assert.equal(usableWindow(s),ceiling)
        assert.equal(s.policy.cfg.usableWindow,ceiling)
        assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
      })
    }
  }

  for (const start of [model,qwen]) for (const event of ['PreToolUse','PostModelRequest']) {
    const next = start===model ? qwen : model
    for (const zero of [false,true]) for (const inline of [false,true]) {
      const name = [type,event,zero?'zero':'ordinary',start,'to',next].join(' ')
      test(name+(inline?' takes the model from usage':' matches requestId without hook turn IDs'),t=>{
        const cap = {model_auto_compact_token_limit:65000}
        const {hook,append,current} = nativeSwitchFixture(t,start,65000,start===model && cap,zero)
        const turn = inline ? {turn_id:'new'} : {}
        const settings = {model:next,...(next===model && cap)}
        hook('UserPromptSubmit',{...turn,prompt:'continue'})
        if (!inline) append('turn_context',{turn_id:'new',requestId:'new-1',...settings})
        for (let n=1;n<=3;n++) {
          const requestId = 'new-'+n, tokens = n===3 ? 64999 : 1400+n
          append(type,{type:'token_count',turn_id:'new',requestId,...(inline && settings),
            info:{last_token_usage:switchUsage('input',tokens)}})
          const result = hook(event,{...turn,requestId})
          const s = current()
          assert.equal(s.latest,tokens)
          assert.equal(s.model,next)
          assert.equal(s.ownerModel,next)
          assert.equal(s.provisionalAlias,undefined)
          assert.equal(s.cost,undefined)
          assert.equal(s.observedRequests,n)
          assert.equal(s.observedCacheReads,0)
          assert.equal(s.policy.cfg.regime,next===model ? 'known_cloud' : 'unlisted_cloud')
          assert.deepEqual(s.policy.cfg.rates,next===model ? [2.5,0.25,15] : [1,0.05,5])
          assert.equal(s.policy.cfg.usableWindow,next===model ? 65000 : 247500)
          assert.equal(/checkpoint/.test(result.hookSpecificOutput?.additionalContext ?? ''),next===model && n===3)
        }
        assert.equal(current().policy.cfg.lambda,next===model ? 1 : 3)
      })
    }
  }
}

const nativeScopes = {
  anonymous:{}, turn:{turn_id:'new'}, request:{requestId:'new-1'}, both:{turn_id:'new',requestId:'new-1'}
}
const checkpointShown = result=>/checkpoint/.test(result.hookSpecificOutput?.additionalContext ?? '')

for (const timing of ['before','after','split']) for (const start of [model,qwen]) {
  for (const scope of ['turn','request','both']) for (const inline of [false,true]) {
    const next = start===model ? qwen : model
    test(['native delayed owner',timing,scope,inline?'count':'context',start,'to',next].join(' '),t=>{
      const cap = {model_auto_compact_token_limit:65000}
      const {hook,current,transcript_path} = nativeSwitchFixture(t,start,65000,start===model && cap,true)
      const ids = nativeScopes[scope]
      const fields = {...ids,model:next,...(next===model && cap)}
      const token_usage = switchUsage('input',1401,7)
      const row = inline ? {type:'event_msg',payload:{type:'token_count',...fields,info:{last_token_usage:token_usage}}}
        : {type:'turn_context',payload:fields}
      const bytes = JSON.stringify(row)+'\n'
      const cut = timing==='before' ? bytes.length : timing==='split' ? 16 : 0
      hook('UserPromptSubmit',{turn_id:ids.turn_id,prompt:'continue'})
      fs.appendFileSync(transcript_path,bytes.slice(0,cut))
      assert.equal(checkpointShown(hook('PostModelRequest',{...ids,token_usage})),false)
      fs.appendFileSync(transcript_path,bytes.slice(cut))
      assert.equal(checkpointShown(hook('PreToolUse',ids)),false)
      const s = current()
      assert.equal(s.ownerModel,next)
      assert.equal(s.model,next)
      assert.equal(s.latest,1401)
      assert.equal(s.observedRequests,1)
      assert.equal(s.observedCacheReads,7)
      assert.equal(s.samples,2)
      assert.equal(s.steps,2)
      assert.equal(s.cost,undefined)
      assert.equal(s.policy.cfg.regime,next===model ? 'known_cloud' : 'unlisted_cloud')
      assert.equal(s.policy.cfg.usableWindow,next===model ? 65000 : 247500)
      const result = hook('PostModelRequest',{turn_id:ids.turn_id,requestId:'new-2',token_usage:switchUsage('input',64999)})
      assert.equal(checkpointShown(result),next===model)
      assert.equal(current().ownerModel,next)
      assert.equal(current().observedRequests,2)
    })
  }
}

test('native delayed owner refreshes billing even with unchanged cache and ceiling',t=>{
  const {hook,append,current} = telemetryFixture(t,'input','short',65000)
  hook('PostModelRequest',{model,requestId:'old',cost:{input:0,output:0},token_usage:switchUsage('input',1200)})
  hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
  const token_usage = switchUsage('input',1401)
  hook('PostModelRequest',{...nativeScopes.turn,token_usage})
  assert.equal(current().policy.cfg.regime,'local')
  append('event_msg',{type:'token_count',...nativeScopes.both,model:qwen,info:{last_token_usage:token_usage}})
  hook('PreToolUse',nativeScopes.both)
  const s = current()
  assert.equal(s.ownerModel,qwen)
  assert.equal(s.cost,undefined)
  assert.equal(s.policy.cfg.regime,'unlisted_cloud')
  assert.equal(s.observedRequests,1)
  assert.equal(s.steps,2)
  hook('PostModelRequest',{...nativeScopes.both,token_usage:switchUsage('input',1402)})
  assert.equal(current().latest,1402)
  assert.equal(current().steps,2)
})

test('native delayed owner can be read by the next request without charging it twice',t=>{
  const {hook,append,current} = nativeSwitchFixture(t,qwen,65000,{},true)
  hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
  hook('PostModelRequest',{...nativeScopes.both,token_usage:switchUsage('input',1401,7)})
  append('turn_context',{...nativeScopes.both,model,model_auto_compact_token_limit:65000})
  const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',token_usage:switchUsage('input',64999)})
  const s = current()
  assert.ok(checkpointShown(result))
  assert.equal(s.ownerModel,model)
  assert.equal(s.latest,64999)
  assert.equal(s.observedRequests,2)
  assert.equal(s.observedCacheReads,7)
  assert.equal(s.steps,3)
})

for (const [kind,ceiling,fallback] of [
  ['separate count',65000,247500],['separate count',244800,900000],
  ['limit only',244800,900000],['no declaration',244800,900000]
]) for (const reader of ['unnamed','same','different']) for (const [scope,countIds] of Object.entries(nativeScopes)) {
  test(['next direct request reads delayed',kind,ceiling,scope,'model',reader].join(' '),t=>{
    const declare = kind!=='no declaration', same = reader!=='different'
    const limits = ceiling===65000 ? {model_auto_compact_token_limit:65000} : {model_context_window:258400}
    const {hook,append,current} = nativeSwitchFixture(t,declare ? qwen : model,ceiling,{})
    const token_usage = switchUsage('input',1401,7)
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
    hook('PostModelRequest',{...nativeScopes.both,token_usage})
    if (declare) append('turn_context',{...nativeScopes.both,model})
    append('event_msg',{type:'token_count',...countIds,
      info:{...limits,...(kind==='separate count' && {last_token_usage:token_usage})}})
    const owner = !same ? qwen : reader==='same' && !declare ? 'provider/GPT-5.4' : model
    const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',
      ...(reader!=='unnamed' && {model:owner}),token_usage:switchUsage('input',ceiling-1)})
    const s = current()
    assert.equal(s.ownerModel,owner)
    assert.equal(s.policy.cfg.usableWindow,same ? ceiling : fallback)
    assert.equal(checkpointShown(result),same)
    assert.equal(s.latest,ceiling-1)
    assert.equal(s.usage.cached_input_tokens,0)
    assert.equal(s.samples,3)
    assert.equal(s.steps,3)
    hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-3',token_usage:switchUsage('input',ceiling)})
    assert.equal(usableWindow(current()),same ? ceiling : fallback)
  })
}

for (const reader of ['direct','tool']) for (const declare of [false,true]) {
  test('single-model delayed window without a request ID, '+reader+' first, context='+declare,t=>{
    const {hook,append,current,transcript_path} = telemetryFixture(t,'input','short',244800)
    hook('SessionStart',{model})
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'go'})
    const token_usage = switchUsage('input',1401,7)
    hook('PostModelRequest',{...nativeScopes.both,token_usage})
    if (declare) append('turn_context',{...nativeScopes.both,model})
    append('token_count',{...nativeScopes.turn,info:{model_context_window:258400,last_token_usage:token_usage}})
    if (reader==='tool') hook('PreToolUse',nativeScopes.both)
    const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',token_usage:switchUsage('input',244799)})
    const s = current()
    assert.equal(s.rollout.offset,fs.statSync(transcript_path).size)
    assert.equal(s.window,258400)
    assert.equal(s.policy.cfg.usableWindow,244800)
    assert.ok(checkpointShown(result))
    assert.equal(s.latest,244799)
    assert.equal(s.observedRequests,2)
    assert.equal(s.observedCacheReads,7)
    assert.equal(s.steps,2)
  })
}

for (const [scope,countIds] of Object.entries(nativeScopes)) for (const limitOnly of [false,true]) {
  for (const promptModel of [false,true]) for (const timing of ['before','after','split']) for (const named of [false,true]) {
    const label = [promptModel?'named prompt':'unnamed prompt',scope,limitOnly?'limit only':'count',
      timing,named?'named B':'unnamed B'].join(' ')
    test('named A without a request ID retains its delayed window, '+label,t=>{
      const {hook,current,transcript_path} = telemetryFixture(t,'input','short',244800)
      hook('SessionStart',{model})
      hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'go',...(promptModel && {model})})
      const token_usage = switchUsage('input',1401,7)
      const info = {model_context_window:258400,...(!limitOnly && {last_token_usage:token_usage})}
      const rows = JSON.stringify({type:'turn_context',payload:{...nativeScopes.both,model}})+'\n'+
        JSON.stringify({type:'token_count',payload:{...countIds,info}})+'\n'
      const cut = timing==='before' ? rows.length : timing==='split' ? 16 : 0
      fs.appendFileSync(transcript_path,rows.slice(0,cut))
      hook('PostModelRequest',{...nativeScopes.turn,model,token_usage})
      fs.appendFileSync(transcript_path,rows.slice(cut))
      const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',
        ...(named && {model}),token_usage:switchUsage('input',244799)})
      const s = current()
      assert.equal(s.rollout.offset,fs.statSync(transcript_path).size)
      assert.equal(s.window,258400)
      assert.equal(s.policy.cfg.usableWindow,244800)
      assert.ok(checkpointShown(result))
      assert.equal(s.observedRequests,2)
      assert.equal(s.observedCacheReads,7)
      assert.equal(s.steps,2)
    })
  }
}

for (const [field,startup,limit,ceiling] of [
  ['model_context_window',950000,258400,244800],
  ['model_auto_compact_token_limit',245000,65000,65000]
]) for (const type of ['token_count','event_msg']) for (const [scope,ids] of Object.entries(nativeScopes)) {
  for (const timing of ['before','after','split']) for (const limitOnly of [false,true]) for (const named of [false,true]) {
    const label = [field,type,scope,timing,limitOnly?'limit only':'count',named?'named B':'unnamed B'].join(' ')
    function report({hook,transcript_path},declared) {
      hook('UserPromptSubmit',{...nativeScopes.turn,model,prompt:'go'})
      const token_usage = switchUsage('input',1401,7)
      const info = {[field]:limit,...(!limitOnly && {last_token_usage:token_usage})}
      const payload = {...ids,info,...(type==='event_msg' && {type:'token_count'})}
      const rows = JSON.stringify({type:'turn_context',payload:{...nativeScopes.both,model:declared}})+'\n'+
        JSON.stringify({type,payload})+'\n'
      const cut = timing==='before' ? rows.length : timing==='split' ? 16 : 0
      fs.appendFileSync(transcript_path,rows.slice(0,cut))
      hook('PostModelRequest',{...nativeScopes.turn,model,token_usage})
      fs.appendFileSync(transcript_path,rows.slice(cut))
      return hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',
        ...(named && {model}),token_usage:switchUsage('input',ceiling-1)})
    }
    test('a delayed count tightens the named prompt’s startup ceiling, '+label,t=>{
      const f = telemetryFixture(t,'input','short',ceiling)
      const {hook,current,transcript_path} = f
      hook('SessionStart',{model,[field]:startup})
      const result = report(f,model)
      const s = current()
      assert.equal(s.rollout.offset,fs.statSync(transcript_path).size)
      assert.equal(field==='model_context_window' ? s.window : s.reportedAutoCompactLimit,limit)
      assert.equal(s.policy.cfg.usableWindow,ceiling)
      assert.ok(checkpointShown(result))
      assert.equal(s.observedRequests,2)
      assert.equal(s.observedCacheReads,7)
      assert.equal(s.steps,2)
      hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-3',model,token_usage:switchUsage('input',ceiling)})
      assert.equal(usableWindow(current()),ceiling)
    })
    test('a foreign count cannot tighten the second turn’s ceiling, '+label,t=>{
      const f = telemetryFixture(t,'input','short',ceiling)
      const {hook,current} = f
      hook('SessionStart',{model,[field]:startup})
      hook('UserPromptSubmit',{turn_id:'old',model,prompt:'old'})
      hook('PostModelRequest',{turn_id:'old',requestId:'old-1',model,token_usage:switchUsage('input',1200)})
      const result = report(f,qwen)
      const s = current(), expected = field==='model_context_window' ? 900000 : 245000
      assert.equal(s.ownerModel,model)
      assert.equal(field==='model_context_window' ? s.window : s.reportedAutoCompactLimit,startup)
      assert.equal(s.policy.cfg.usableWindow,expected)
      assert.equal(checkpointShown(result),false)
      assert.ok(!s.checkpointNotified)
      const next = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-3',model,
        [field]:startup,token_usage:switchUsage('input',expected-1)})
      assert.ok(checkpointShown(next))
    })
  }
}

for (const reader of ['PreToolUse','PostToolUse']) for (const timing of ['before','after']) {
  for (const explicit of [false,true]) for (const declared of [qwen,model]) {
    const label = [reader,timing,'A',explicit?'with ID':'without ID',declared].join(' ')
    test('a tool between the declaration and count preserves the ceiling owner, '+label,t=>{
      const {hook,append,current} = telemetryFixture(t,'input','short',65000)
      hook('SessionStart',{model,model_auto_compact_token_limit:245000})
      hook('UserPromptSubmit',{turn_id:'old',model,prompt:'old'})
      hook('PostModelRequest',{turn_id:'old',requestId:'old-1',model,token_usage:switchUsage('input',1200)})
      hook('UserPromptSubmit',{...nativeScopes.turn,model,prompt:'go'})
      const ids = explicit ? nativeScopes.both : nativeScopes.turn
      const token_usage = switchUsage('input',1401,7)
      const report = ()=>hook('PostModelRequest',{...ids,model,token_usage})
      if (timing==='after') report()
      append('turn_context',{...nativeScopes.both,model:declared})
      hook(reader,{...ids,model,tool_name:'Read',tool_input:{path:'README.md'}})
      append('token_count',{...nativeScopes.turn,info:{model_auto_compact_token_limit:65000,last_token_usage:token_usage}})
      if (timing==='before') report()
      const next = (requestId,input)=>hook('PostModelRequest',{...nativeScopes.turn,requestId,model,
        token_usage:switchUsage('input',input)})
      const same = declared===model
      assert.equal(checkpointShown(next('new-2',64999)),same)
      const s = current()
      assert.equal(s.ownerModel,model)
      assert.equal(s.policy.cfg.usableWindow,same ? 65000 : 245000)
      assert.equal(s.observedRequests,3)
      assert.equal(s.observedCacheReads,7)
      assert.equal(checkpointShown(next('new-3',244999)),!same)
    })
  }
}

test('a request-only count cannot tighten another model’s startup limit on the first report',t=>{
  const {hook,append,current} = telemetryFixture(t,'input','short',65000)
  hook('SessionStart',{model,model_auto_compact_token_limit:245000})
  hook('UserPromptSubmit',{...nativeScopes.turn,model,prompt:'go'})
  append('turn_context',{...nativeScopes.both,model:qwen})
  append('token_count',{...nativeScopes.request,info:{model_auto_compact_token_limit:65000}})
  hook('PostModelRequest',{...nativeScopes.turn,model,token_usage:switchUsage('input',1401,7)})
  const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',token_usage:switchUsage('input',64999)})
  assert.equal(usableWindow(current()),245000)
  assert.equal(checkpointShown(result),false)
})

for (const split of [false,true]) {
  test('a turn-only limit respects '+(split ? 'a foreign declaration from the last read' : 'a different declared request'),t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',65000)
    hook('SessionStart',{model,model_auto_compact_token_limit:245000})
    hook('UserPromptSubmit',{...nativeScopes.turn,model,prompt:'go'})
    append('turn_context',{...nativeScopes.both,model:split ? qwen : model})
    const count = ()=>append('token_count',{...nativeScopes.turn,info:{model_auto_compact_token_limit:65000}})
    if (!split) count()
    hook('PostModelRequest',{...nativeScopes.turn,...(!split && {requestId:'other'}),model,token_usage:switchUsage('input',1401)})
    if (split) count()
    const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',token_usage:switchUsage('input',64999)})
    assert.equal(usableWindow(current()),245000)
    assert.equal(checkpointShown(result),false)
  })
}

for (const reader of ['PreToolUse','PostModelRequest','UserPromptSubmit']) for (const cache of [0,40000]) {
  test(reader+' reads the delayed measurement once, cached='+cache,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',244800)
    hook('SessionStart',{model:qwen})
    hook('PostCompact')
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'go',model:qwen})
    const usage = n=>({...switchUsage('input',125001+(n-1)*4000,n===1 ? cache : 0),output_tokens:3500})
    hook('PostModelRequest',{...nativeScopes.turn,model:qwen,token_usage:usage(1)})
    append('turn_context',{...nativeScopes.both,model:qwen})
    append('token_count',{...nativeScopes.both,info:{model_context_window:258400,last_token_usage:usage(1)}})
    hook(reader,{...nativeScopes.both,...(reader==='UserPromptSubmit' && {prompt:'continue'})})
    const s = current()
    assert.equal(s.observedRequests,1)
    assert.equal(s.observedCacheReads,cache)
    assert.equal(s.samples,1)
    assert.equal(s.steps,1)
    assert.equal(s.policy.postFoldRemaining,7)
    assert.equal(usableWindow(s),244800)
    for (let n=2;n<=9;n++) {
      const turn_id = n<6 ? 'new' : 'followup'
      if (n===6) hook('UserPromptSubmit',{turn_id,prompt:'continue',model:qwen})
      hook('PostModelRequest',{turn_id,requestId:'new-'+n,model:qwen,token_usage:usage(n)})
      if (n===2) assert.equal(current().policy.cfg.lambda,2)
      if (n===8) assert.equal(current().policy.rentDone,0)
    }
    assert.ok(current().policy.rentDone>0)
  })
}

for (const first of ['prompt','context','tool']) {
  test('a delayed limit remembers the request ID first seen on the '+first,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',65000)
    const ids = first==='prompt' ? nativeScopes.both : nativeScopes.turn
    hook('UserPromptSubmit',{...ids,model,prompt:'go'})
    if (first==='context') append('turn_context',{...nativeScopes.both,model})
    hook('PostModelRequest',{...nativeScopes.turn,token_usage:switchUsage('input',1401)})
    if (first==='tool') {
      append('turn_context',{...nativeScopes.both,model})
      hook('PreToolUse',nativeScopes.both)
    }
    append('token_count',{requestId:'new-1',model_auto_compact_token_limit:65000})
    const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',token_usage:switchUsage('input',64999)})
    assert.ok(checkpointShown(result))
    assert.equal(current().steps,2)
  })
}

for (const reader of ['PostModelRequest','PreToolUse']) {
  test('named A without a request ID leaves a new measured request to '+reader,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',244800)
    hook('SessionStart',{model})
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'go'})
    const token_usage = {...switchUsage('input',1401,7),output_tokens:23}
    hook('PostModelRequest',{...nativeScopes.turn,model,token_usage})
    const next = {...nativeScopes.turn,requestId:'new-2'}
    append('turn_context',{...next,model})
    append('token_count',{...next,info:{last_token_usage:{...token_usage,output_tokens:89}}})
    hook(reader,next)
    const s = current()
    assert.equal(s.observedRequests,2)
    assert.equal(s.usage.output_tokens,89)
    assert.equal(s.steps,2)
  })
}

for (const timing of ['before','split']) {
  test('an anonymous count tightens a larger startup window, '+timing,t=>{
    const {hook,append,current,transcript_path} = telemetryFixture(t,'input','short',244800)
    hook('SessionStart',{model,model_context_window:950000})
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'go'})
    append('turn_context',{...nativeScopes.both,model})
    const token_usage = switchUsage('input',1401,7)
    const bytes = JSON.stringify({type:'token_count',payload:{model_context_window:258400,last_token_usage:token_usage}})+'\n'
    const cut = timing==='before' ? bytes.length : 16
    fs.appendFileSync(transcript_path,bytes.slice(0,cut))
    hook('PostModelRequest',{...nativeScopes.both,token_usage})
    fs.appendFileSync(transcript_path,bytes.slice(cut))
    const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',token_usage:switchUsage('input',244799)})
    assert.equal(current().window,258400)
    assert.ok(checkpointShown(result))
  })
}

for (const conflict of ['declaration','reader']) for (const scope of ['turn','both']) {
  test('equal input totals cannot transfer delayed limits across models, conflicting '+conflict+' '+scope,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',65000)
    hook('SessionStart',{model})
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'go'})
    const token_usage = switchUsage('input',1401,7)
    hook('PostModelRequest',{...nativeScopes.both,model,token_usage})
    append('turn_context',{...nativeScopes.both,model:conflict==='declaration' ? qwen : model})
    append('token_count',{...nativeScopes[scope],model_auto_compact_token_limit:65000,last_token_usage:token_usage})
    hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',model:conflict==='reader' ? qwen : model,
      token_usage:switchUsage('input',1401)})
    const s = current()
    assert.equal(s.reportedAutoCompactLimit,undefined)
    assert.equal(usableWindow(s),247500)
    assert.equal(s.usage.cached_input_tokens,0)
    assert.equal(s.steps,2)
  })
}

for (const matching of [true,false]) {
  test('a turn-only count respects the declared request, matching='+matching,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',65000)
    hook('SessionStart',{model})
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'go'})
    hook('PostModelRequest',{...nativeScopes.both,model,token_usage:switchUsage('input',1401)})
    const target = matching ? qwen : model
    append('turn_context',{...nativeScopes.turn,model:target,requestId:matching ? 'new-2' : 'other'})
    const token_usage = switchUsage('input',64999)
    append('token_count',{...nativeScopes.turn,model_auto_compact_token_limit:65000,last_token_usage:token_usage})
    const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',model:target,token_usage})
    assert.equal(usableWindow(current()),matching ? 65000 : 247500)
    assert.equal(checkpointShown(result),matching)
  })
}

test('a delayed limit without a model binds to the first named direct request',t=>{
  const {hook,append,current} = telemetryFixture(t,'input','short',65000)
  hook('PostModelRequest',{...nativeScopes.both,token_usage:switchUsage('input',1401)})
  append('token_count',{...nativeScopes.both,model_auto_compact_token_limit:65000})
  const result = hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',model,token_usage:switchUsage('input',64999)})
  assert.equal(usableWindow(current()),65000)
  assert.ok(checkpointShown(result))
})

test('a late breakdown cannot transfer a different turn’s limit without a prompt boundary',t=>{
  const {hook,append,current} = nativeSwitchFixture(t,qwen,65000,{})
  const token_usage = switchUsage('input',1401)
  hook('UserPromptSubmit',{prompt:'continue'})
  hook('PostModelRequest',{...nativeScopes.both,token_usage})
  append('turn_context',{...nativeScopes.both,model})
  append('token_count',{...nativeScopes.both,model_auto_compact_token_limit:65000,last_token_usage:token_usage})
  const result = hook('PostModelRequest',{turn_id:'other',requestId:'other',model:qwen,token_usage:switchUsage('input',64999)})
  assert.equal(usableWindow(current()),247500)
  assert.equal(checkpointShown(result),false)
})

for (const conflict of ['model','request','turn']) {
  test('native delayed owner ignores conflicting '+conflict,t=>{
    const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:65000},true)
    const ids = nativeScopes.both, token_usage = switchUsage('input',1401)
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
    hook('PostModelRequest',{...ids,token_usage,...(conflict==='model' && {model})})
    append('event_msg',{type:'token_count',...ids,model:qwen,info:{last_token_usage:token_usage},
      ...(conflict==='request' && {requestId:'other'}),...(conflict==='turn' && {turn_id:'other'})})
    hook('PreToolUse',ids)
    const s = current()
    assert.equal(s.ownerModel,model)
    assert.equal(usableWindow(s),65000)
    assert.equal(s.observedCacheReads,100)
    assert.equal(s.observedRequests,2)
    assert.equal(s.steps,2)
  })
}

for (const early of [true,false]) for (const rowId of [true,false]) for (const directId of [true,false]) {
  for (const cache of [0,40000]) {
    const name = ['native measurement',early?'before':'after','prompt','row ID',rowId,'direct ID',directId,'cache',cache]
    test(name.join(' '),t=>{
      const {hook,append,current} = telemetryFixture(t,'input','short',65000)
      hook('PostCompact')
      const ids = present=>present ? nativeScopes.both : nativeScopes.turn
      const token_usage = {...switchUsage('input',50000,cache),output_tokens:13,reasoning_output_tokens:4}
      const count = ()=>append('event_msg',{type:'token_count',...ids(rowId),model:qwen,info:{last_token_usage:token_usage}})
      if (early) count()
      hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
      if (!early) count()
      hook('PostModelRequest',{...ids(directId),token_usage})
      const s = current()
      assert.equal(s.ownerModel,qwen)
      assert.equal(s.observedRequests,1)
      assert.equal(s.observedCacheReads,cache)
      assert.equal(s.samples,1)
      assert.equal(s.steps,1)
      assert.equal(s.policy.postFoldRemaining,7)
      if (rowId || directId) {
        hook('PostModelRequest',{...nativeScopes.both,token_usage:{...token_usage,input_tokens:50001}})
        assert.equal(current().latest,50001)
        assert.equal(current().steps,1)
      }
      hook('PostModelRequest',{...nativeScopes.turn,requestId:'new-2',token_usage:switchUsage('input',50002)})
      assert.equal(current().observedRequests,2)
      assert.equal(current().observedCacheReads,cache)
      assert.equal(current().policy.cfg.lambda,2)
    })
  }
}

// The model may travel exclusively on the count. Exercise the first decision
// and the next two requests, including the anonymous direct-usage fallback.
for (const [scope,first] of Object.entries(nativeScopes)) for (const start of [model,qwen]) {
  const next = start===model ? qwen : model
  for (const inline of [true,false]) for (const early of [true,false]) for (const direct of [true,false]) {
    for (const length of [1,3]) for (const zero of [false,true]) {
      const name = ['native ownership',scope,start,'to',next,inline?'inline':'context',early?'before':'after',
        direct?'direct':'rollout',length,zero?'zero':'ordinary'].join(' ')
      test(name,t=>{
        const cap = {model_auto_compact_token_limit:65000}
        const {hook,append,current} = nativeSwitchFixture(t,start,65000,start===model && cap,zero)
        const settings = {model:next,...(next===model && cap)}
        const count = (ids,usage,fields)=>append('event_msg',{type:'token_count',...ids,
          info:{...fields,last_token_usage:usage}})
        const tokens = n=>switchUsage('input',n===length ? 64999 : 1400+n)
        const declare = ()=>inline ? count(first,tokens(1),settings) : append('turn_context',{...first,...settings})
        if (early) declare()
        const prompt = hook('UserPromptSubmit',{turn_id:first.turn_id,prompt:'continue'})
        if (!early) declare()
        let notices = Number(checkpointShown(prompt))
        for (let n=1;n<=length;n++) {
          const ids = {...first,...(first.requestId && {requestId:'new-'+n})}
          const token_usage = tokens(n)
          if (!inline || n>1) count(ids,token_usage,inline && settings)
          const result = hook('PostModelRequest',{...ids,...(direct && {token_usage})})
          notices += Number(checkpointShown(result))
          const s = current()
          assert.equal(s.ownerModel,next)
          assert.equal(s.model,next)
          assert.equal(s.provisionalAlias,undefined)
          assert.equal(s.latest,token_usage.input_tokens)
          assert.equal(s.observedRequests,n)
          assert.equal(s.samples,n+1)
          assert.equal(s.observedCacheReads,0)
          assert.equal(s.cost,undefined)
          assert.equal(s.policy.cfg.regime,next===model ? 'known_cloud' : 'unlisted_cloud')
          assert.equal(s.policy.cfg.usableWindow,next===model ? 65000 : 247500)
          assert.equal(notices,Number(next===model && n===length))
        }
      })
    }
  }
}

// Prompt and report identities are independent. A declaration can precede
// either hook and may have a turn only, even when the count has both IDs.
for (const [prompt,promptIds] of Object.entries(nativeScopes)) for (const [report,reportIds] of Object.entries(nativeScopes)) {
  for (const ceiling of [65000,244800]) for (const early of [true,false]) for (const direct of [true,false]) {
    for (const inline of [false,true]) for (const identified of [false,true]) {
      const name = ['native limits',ceiling,'prompt',prompt,'report',report,early?'before':'after',
        direct?'direct':'rollout',inline?'inline':'context',identified?'request':'turn'].join(' ')
      test(name,t=>{
        const wide = ceiling===244800
        const old = wide ? {model_context_window:950000} : {model_auto_compact_token_limit:200000}
        const limits = wide ? {model_context_window:258400} : {model_auto_compact_token_limit:65000}
        const {hook,append,current} = nativeSwitchFixture(t,model,ceiling,old,true)
        const fields = {model:qwen,...limits,...(identified ? nativeScopes.both : nativeScopes.turn)}
        const declare = ()=>inline ? append('event_msg',{type:'token_count',info:fields}) : append('turn_context',fields)
        if (early) declare()
        hook('UserPromptSubmit',{...promptIds,model:qwen,prompt:'continue'})
        if (!early) declare()
        const token_usage = switchUsage('input',ceiling-1)
        append('event_msg',{type:'token_count',...nativeScopes.both,info:{last_token_usage:token_usage}})
        const result = hook('PostModelRequest',{...reportIds,model:qwen,...(direct && {token_usage})})
        const s = current()
        assert.equal(s.ownerModel,qwen)
        assert.equal(s.latest,ceiling-1)
        assert.equal(s.observedCacheReads,0)
        assert.equal(s.cost,undefined)
        assert.equal(s.records.some(r=>r.pendingLimits),false)
        assert.equal(usableWindow(s),ceiling)
        assert.equal(s.policy.cfg.usableWindow,ceiling)
        assert.ok(checkpointShown(result))
      })
    }
  }
}

for (const via of ['prompt','report','rollout']) for (const early of [true,false]) {
  for (const [scope,ids] of Object.entries(nativeScopes)) for (const direct of [true,false]) {
    test(['native limits with disjoint IDs',via,scope,early?'before':'after',direct?'direct':'rollout'].join(' '),t=>{
      const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:200000})
      const declare = ()=>append('turn_context',{...ids,model:qwen,model_auto_compact_token_limit:65000})
      if (early) declare()
      hook('UserPromptSubmit',{prompt:'continue',...(via==='prompt' && {model:qwen})})
      if (!early) declare()
      const report = {...(!ids.turn_id && nativeScopes.turn),...(!ids.requestId && nativeScopes.request)}
      const token_usage = switchUsage('input',64999)
      if (!direct || via==='rollout') append('event_msg',{type:'token_count',...report,
        info:{...(via==='rollout' && {model:qwen}),last_token_usage:token_usage}})
      const result = hook('PostModelRequest',{...report,...(via==='report' && {model:qwen}),...(direct && {token_usage})})
      const s = current()
      assert.equal(s.ownerModel,qwen)
      assert.equal(usableWindow(s),65000)
      assert.equal(s.latest,64999)
      assert.ok(checkpointShown(result))
    })
  }
}

for (const ceiling of [65000,244800]) for (const type of ['event_msg','token_count']) {
  test('first transcript on an unnamed prompt cannot confirm its own old '+type+' at '+ceiling,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',ceiling)
    const old = {model:qwen,turn_id:'earlier',model_context_window:950000,model_auto_compact_token_limit:245000}
    const limits = ceiling===65000 ? {model_auto_compact_token_limit:ceiling} : {model_context_window:258400}
    append('turn_context',old)
    append(type,{type:'token_count',turn_id:old.turn_id,info:{...old,last_token_usage:{input_tokens:75}}})
    hook('SessionStart',{model,...limits,transcript_path:undefined})
    hook('UserPromptSubmit',{prompt:'continue'})
    assert.equal(current().ownerModel,model)
    assert.equal(current().latest,undefined)
    const result = hook('PostModelRequest',{model,...nativeScopes.both,token_usage:switchUsage('input',ceiling-1)})
    assert.equal(usableWindow(current()),ceiling)
    assert.ok(checkpointShown(result))
  })
}

for (const via of ['prompt','report','rollout']) for (const target of [qwen,model,'another']) {
  for (const direct of [true,false]) for (const [scope,promptIds] of Object.entries(nativeScopes)) {
    test(['declared limits confirmed by',via,target,direct?'direct':'rollout',scope].join(' '),t=>{
      const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:200000})
      const ids = nativeScopes.both
      append('turn_context',{...ids,model:qwen,model_auto_compact_token_limit:65000})
      hook('UserPromptSubmit',{...promptIds,prompt:'continue',model:via==='prompt' ? target : qwen})
      const token_usage = switchUsage('input',64999)
      append('event_msg',{type:'token_count',...ids,...(via==='rollout' && {model:target}),info:{last_token_usage:token_usage}})
      const result = hook('PostModelRequest',{...ids,...(via==='report' && {model:target}),...(direct && {token_usage})})
      const s = current()
      assert.equal(s.ownerModel,target)
      assert.equal(s.provisionalAlias,undefined)
      assert.equal(s.latest,64999)
      assert.equal(usableWindow(s),target===qwen ? 65000 : target===model ? 200000 : 247500)
      assert.equal(checkpointShown(result),target===qwen)
    })
  }
}

for (const direct of [true,false]) for (const early of [true,false]) {
  test('a provisional alias rejects a different request on the same turn, early='+early+' direct='+direct,t=>{
    const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:200000})
    const declare = ()=>append('turn_context',{...nativeScopes.turn,requestId:'other',model:qwen,
      model_auto_compact_token_limit:65000})
    if (early) declare()
    hook('UserPromptSubmit',{...nativeScopes.turn,model:qwen,prompt:'continue'})
    if (!early) declare()
    const token_usage = switchUsage('input',64999)
    append('event_msg',{type:'token_count',...nativeScopes.both,model:qwen,info:{last_token_usage:token_usage}})
    const result = hook('PostModelRequest',{...nativeScopes.both,...(direct && {token_usage})})
    assert.equal(current().ownerModel,qwen)
    assert.equal(usableWindow(current()),247500)
    assert.equal(checkpointShown(result),false)
  })
}

for (const [scope,ids] of Object.entries(nativeScopes)) {
  test('a direct report binds the inline request once and flushes its pending limits, '+scope,t=>{
    const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:200000},true)
    hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
    append('turn_context',{...nativeScopes.both,model_auto_compact_token_limit:65000})
    hook('PostModelRequest',nativeScopes.both)
    assert.ok(current().records.some(r=>r.pendingLimits))
    const token_usage = switchUsage('input',64999)
    append('event_msg',{type:'token_count',...nativeScopes.both,model:qwen,info:{last_token_usage:token_usage}})
    const result = hook('PostModelRequest',{...ids,token_usage})
    assert.equal(current().ownerModel,qwen)
    assert.equal(current().records.some(r=>r.pendingLimits),false)
    assert.equal(usableWindow(current()),65000)
    assert.ok(checkpointShown(result))
    hook('PostModelRequest',{...nativeScopes.both,token_usage:switchUsage('input',64998)})
    const s = current()
    assert.equal(s.latest,64998)
    assert.equal(s.observedRequests,1)
    assert.equal(s.observedCacheReads,0)
    assert.equal(s.samples,2)
  })
}

for (const scope of ['turn','request','both']) for (const partial of [true,false]) {
  test('the direct counts win over a named rollout correction, '+scope+' partial='+partial,t=>{
    const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:65000},true)
    const ids = nativeScopes[scope]
    hook('UserPromptSubmit',{turn_id:ids.turn_id,prompt:'continue'})
    const last_token_usage = {cached_input_tokens:900,...(!partial && {input_tokens:1000})}
    append('event_msg',{type:'token_count',...ids,info:{model:qwen,last_token_usage}})
    const result = hook('PostModelRequest',{...ids,token_usage:switchUsage('input',64999)})
    const s = current()
    assert.equal(s.ownerModel,qwen)
    assert.equal(s.latest,64999)
    assert.equal(s.observedCacheReads,0)
    assert.equal(s.cost,undefined)
    assert.equal(checkpointShown(result),false)
  })
}

for (const split of [false,true]) {
  test('a model-only declaration preserves the earlier limits for the same request, split='+split,t=>{
    const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:200000})
    const ids = nativeScopes.both
    append('turn_context',{...ids,model:qwen,model_auto_compact_token_limit:65000})
    const repeat = ()=>append('event_msg',{type:'token_count',...ids,info:{model:qwen}})
    if (!split) repeat()
    hook('UserPromptSubmit',{model:qwen,prompt:'continue'})
    if (split) repeat()
    hook('PreToolUse',ids)
    const result = hook('PostModelRequest',{...ids,transcript_path:undefined,token_usage:switchUsage('input',64999)})
    assert.equal(current().ownerModel,qwen)
    assert.equal(usableWindow(current()),65000)
    assert.ok(checkpointShown(result))
  })
}

test('a late breakdown stays on the previous request when an inline count changes owners',t=>{
  const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:65000},true)
  hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
  append('event_msg',{type:'token_count',turn_id:'old',requestId:'old',info:{last_token_usage:switchUsage('input',1200,300)}})
  const token_usage = switchUsage('input',64999,7)
  append('event_msg',{type:'token_count',...nativeScopes.both,model:qwen,info:{last_token_usage:token_usage}})
  hook('PostModelRequest',{...nativeScopes.both,token_usage})
  const s = current()
  assert.equal(s.ownerModel,qwen)
  assert.equal(s.observedCacheReads,7)
  assert.equal(s.observedRequests,1)
  assert.equal(s.records.find(r=>r.seq===1).cacheRead,300)
})

test('equal counts on a turn bind the direct report to the request that supplied its model',t=>{
  const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:65000},true)
  hook('UserPromptSubmit',{...nativeScopes.turn,prompt:'continue'})
  const token_usage = switchUsage('input',64999)
  for (const requestId of ['earlier','current']) append('event_msg',{type:'token_count',...nativeScopes.turn,
    requestId,...(requestId==='current' && {model:qwen}),info:{last_token_usage:token_usage}})
  hook('PostModelRequest',{...nativeScopes.turn,token_usage})
  hook('PostModelRequest',{...nativeScopes.turn,requestId:'current',token_usage:switchUsage('input',64998)})
  const s = current()
  assert.equal(s.ownerModel,qwen)
  assert.equal(s.latest,64998)
  assert.equal(s.observedRequests,1)
  assert.equal(s.samples,2)
})

for (const event of ['PreToolUse','PostModelRequest']) for (const named of [true,false]) {
  test(event+' flushes a saved limit on the first matching rollout, named='+named,t=>{
    const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:200000})
    const ids = {turn_id:'new',requestId:'new-1'}
    hook('UserPromptSubmit',{turn_id:'new',model:qwen,prompt:'continue'})
    append('turn_context',{...ids,...(named && {model:qwen}),model_auto_compact_token_limit:65000})
    hook('PostModelRequest',ids)
    assert.ok(current().records.some(r=>r.pendingLimits))
    append('event_msg',{type:'token_count',...ids,info:{last_token_usage:switchUsage('input',64999)}})
    const result = hook(event,ids)
    const s = current()
    assert.equal(s.records.some(r=>r.pendingLimits),false)
    assert.equal(s.ownerModel,qwen)
    assert.equal(s.policy.cfg.usableWindow,65000)
    assert.match(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
  })
}

for (const match of [true,false]) {
  test('pre-prompt declaration without hook turn IDs requires matching requestId, match='+match,t=>{
    const {hook,append,current} = nativeSwitchFixture(t,qwen,65000,{},true)
    append('turn_context',{turn_id:'new',requestId:'declared',model,model_auto_compact_token_limit:65000})
    hook('UserPromptSubmit',{prompt:'continue'})
    assert.equal(current().ownerModel,qwen)
    const requestId = match ? 'declared' : 'other'
    append('event_msg',{type:'token_count',turn_id:'new',requestId,info:{last_token_usage:switchUsage('input',64999)}})
    const result = hook('PreToolUse',{requestId})
    const s = current()
    assert.equal(s.ownerModel,match ? model : qwen)
    assert.equal(s.observedCacheReads,match ? 0 : 100)
    assert.equal(s.policy.cfg.usableWindow,match ? 65000 : 247500)
    assert.equal(/checkpoint/.test(result.hookSpecificOutput?.additionalContext ?? ''),match)
  })
}

test('ID-only rollout ignores a different request’s ceiling on the same turn',t=>{
  const {hook,append,current} = nativeSwitchFixture(t,model,65000,{model_auto_compact_token_limit:200000})
  hook('UserPromptSubmit',{turn_id:'new',model:qwen,prompt:'continue'})
  append('turn_context',{turn_id:'new',requestId:'other',model:qwen,model_auto_compact_token_limit:65000})
  const ids = {turn_id:'new',requestId:'current'}
  append('event_msg',{type:'token_count',...ids,info:{last_token_usage:switchUsage('input',64999)}})
  const result = hook('PostModelRequest',ids)
  assert.equal(current().ownerModel,qwen)
  assert.equal(current().policy.cfg.usableWindow,247500)
  assert.doesNotMatch(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
})

for (const source of ['matching request','other request','other model']) {
  test('rollout switch without a tool request ID uses the token row with '+source,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',65000)
    hook('PostModelRequest',{model,turn_id:'old',request_id:'old',model_auto_compact_token_limit:65000,
      cost:{input:0,output:0},token_usage:switchUsage('input',1200,100)})
    hook('UserPromptSubmit',{turn_id:'new',prompt:'continue'})
    append('turn_context',{turn_id:'new',request_id:'declared',model:qwen})
    const match = source==='matching request'
    if (match) hook('PreToolUse',{turn_id:'new'})
    append('event_msg',{type:'token_count',turn_id:'new',request_id:source==='other request'?'other':'declared',
      info:{...(source==='other model' && {model:'third'}),last_token_usage:switchUsage('input',1400)}})
    hook('PreToolUse',{turn_id:'new'})
    const s = current()
    assert.equal(s.model,match ? qwen : model)
    assert.equal(s.latest,source==='other model' ? 1200 : 1400)
    assert.equal(s.observedCacheReads,match ? 0 : 100)
    assert.deepEqual(s.cost,match ? undefined : {input:0,output:0})
    assert.equal(s.policy.cfg.regime,match ? 'unlisted_cloud' : 'local')
    assert.equal(usableWindow(s),match ? 247500 : 65000)
  })
}

for (const match of [true,false]) {
  test('a tool-read declaration applies only to its own request, match='+match,t=>{
    const {hook,append,current} = telemetryFixture(t,'input','short',65000)
    hook('PostModelRequest',{model:qwen,turn_id:'old',request_id:'old',cost:{input:0,output:0},
      token_usage:switchUsage('input',1200,100)})
    hook('UserPromptSubmit',{turn_id:'new',prompt:'continue'})
    append('turn_context',{turn_id:'new',request_id:'declared',model,model_auto_compact_token_limit:65000})
    hook('PreToolUse',{turn_id:'new'})
    assert.equal(current().model,qwen)
    assert.equal(current().observedCacheReads,100)
    const result = hook('PostModelRequest',{turn_id:'new',request_id:match?'declared':'other',
      transcript_path:undefined,token_usage:switchUsage('input',64999)})
    const s = current()
    assert.equal(s.model,match ? model : qwen)
    assert.equal(s.observedCacheReads,match ? 0 : 100)
    assert.equal(s.policy.cfg.regime,match ? 'known_cloud' : 'local')
    assert.equal(usableWindow(s),match ? 65000 : 247500)
    assert.equal(/checkpoint/.test(result.hookSpecificOutput?.additionalContext ?? ''),match)
  })
}

for (const format of ['input','messages']) for (const previous of ['known_cloud','local']) {
  for (const path of ['prompt','resume']) {
    test(format+' native '+path+' switches from '+previous+' to Qwen',t=>{
      const {hook,append,current} = telemetryFixture(t,format,'short',65000)
      const limits = {model_context_window:261250,model_auto_compact_token_limit:65000}
      const cost = previous==='local' ? {input:0,output:0} : undefined
      hook('SessionStart',{model,...limits})
      hook('UserPromptSubmit',{model,turn_id:'old',prompt:'start'})
      append('turn_context',{model,turn_id:'old',...limits})
      hook('PostModelRequest',{model,turn_id:'old',request_id:'old',cost,token_usage:switchUsage(format,1200,100)})
      const old = current()
      assert.equal(old.policy.cfg.regime,previous)
      assert.equal(usableWindow(old),65000)
      assert.equal(old.observedCacheReads,100)

      if (path==='resume') hook('SessionStart',{source:'resume',model:qwen})
      hook('UserPromptSubmit',{turn_id:'new',prompt:'continue',...(path==='prompt' && {model:qwen})})
      append('turn_context',{model:qwen,turn_id:'new'})
      for (let n=1;n<=3;n++) {
        const tokens = n===3 ? 64999 : 1300+n
        const result = hook('PostModelRequest',{model:qwen,turn_id:'new',request_id:'new-'+n,
          token_usage:switchUsage(format,tokens)})
        const s = current()
        assert.equal(s.proxy,undefined)
        assert.equal(s.model,qwen)
        assert.equal(s.ownerModel,qwen)
        assert.equal(s.provisionalAlias,undefined)
        assert.equal(s.cost,undefined)
        assert.equal(s.latest,tokens)
        assert.equal(s.observedRequests,n)
        assert.equal(s.observedCacheReads,0)
        assert.equal(s.policy.cfg.regime,'unlisted_cloud')
        assert.deepEqual(s.policy.cfg.rates,[1,0.05,5])
        assert.equal(s.policy.cfg.usableWindow,247500)
        assert.doesNotMatch(result.hookSpecificOutput?.additionalContext ?? '',/checkpoint/)
      }
      assert.equal(current().policy.cfg.lambda,3)
    })
  }
}

for (const format of ['input','messages']) for (const stream of [false,true]) {
  for (const ceiling of [65000,244800]) for (const path of ['startup','reconnect']) {
    test(format+' '+(stream?'SSE':'JSON')+' '+path+' pre-prompt alias preserves '+ceiling,async t=>{
      const {home,session_id,proxy,hook,append,current} = telemetryFixture(t,format,'short',ceiling)
      const limits = ceiling===65000 ? {model_auto_compact_token_limit:ceiling} : {model_context_window:258400}
      const wire = {model:'work-alias',model_context_window:undefined,stream}
      function reply(n,tokens,cache=0) {
        const response = {model,id:'reply-'+n,usage:switchUsage(format,tokens,cache)}
        return stream ? [format==='input' ? {type:'response.completed',response} : {choices:[],...response}] : response
      }
      if (path==='reconnect') {
        const {s} = await proxy(session_id,cloud)([now],{...wire,model,...limits},reply(0,1200,100))
        disconnect(home,session_id,s.proxy.instance)
      } else hook('SessionStart',{model,...limits})
      assert.equal(usableWindow(current()),ceiling)
      append('turn_context',{turn_id:'new',model:wire.model})
      hook('UserPromptSubmit',{turn_id:'new',model:wire.model,prompt:'continue'})
      const pending = current()
      assert.equal(usableWindow(pending),ceiling)
      assert.ok(!pending.confirmedModels?.includes(wire.model))
      assert.equal(pending.modelAliases?.[wire.model],undefined)

      const send = proxy(session_id,cloud)
      for (const n of [1,2]) {
        const {s,sent} = await send(historyAt(ceiling-n,format),wire,reply(n,ceiling-n))
        assert.match(sent.at(-1).content,/urgent/)
        assert.equal(s.proxy.authorization?.mode,'urgent')
        assert.equal(s.model,model)
        assert.equal(s.modelAliases?.[wire.model],model)
        assert.equal(s.observedCacheReads,path==='reconnect' ? 100 : 0)
        assert.equal(usableWindow(s),ceiling)
      }
    })
  }

  const switches = [[model,qwen,'reconnect'],[qwen,model,'reconnect'],[qwen,model,'resume']]
  for (const [start,next,path] of switches) for (const zero of [false,true]) {
    const previous = zero ? 'local' : start===model ? 'known_cloud' : 'unlisted_cloud'
    const target = next===model ? 'known cloud' : 'unlisted cloud'
    test(format+' '+(stream?'SSE':'JSON')+' switches from '+previous+' to '+target+' on '+path,async t=>{
      const {home,proxy} = fixture(t,format)
      const id = 'reconnect'
      fs.writeFileSync(join(home,'config.toml'),'model_context_window=275000')
      function report(model,tokens,cache=0) {
        const response = {model,usage:switchUsage(format,tokens,cache)}
        return stream ? [format==='input' ? {type:'response.completed',response} : {choices:[],...response}] : response
      }
      const cost = zero ? {input:0,output:0} : undefined
      const {s:old} = await proxy(id,cloud)([now],{model:start,stream,cost,model_context_window:261250,
        model_auto_compact_token_limit:65000},report(start,1200,100))
      assert.equal(old.policy.cfg.regime,previous)
      assert.equal(usableWindow(old),65000)
      assert.equal(old.observedCacheReads,100)
      disconnect(home,id,old.proxy.instance)
      if (path==='resume') {
        handle(home,{session_id:id,hook_event_name:'SessionStart',source:'resume',model:next})
        handle(home,{session_id:id,hook_event_name:'UserPromptSubmit',model:next,prompt:'continue'})
      }

      const send = proxy(id,cloud)
      const wire = {model:next,model_context_window:undefined,stream}
      for (let n=1;n<=3;n++) {
        const {s} = await send(historyAt(1300+n,format),wire,report(next,1300+n))
        assert.equal(s.model,next)
        assert.equal(s.ownerModel,next)
        assert.equal(s.modelAliases?.[qwen],undefined)
        assert.equal(s.provisionalAlias,undefined)
        assert.equal(s.cost,undefined)
        assert.equal(s.window,undefined)
        assert.equal(s.reportedAutoCompactLimit,undefined)
        assert.equal(s.observedRequests,n)
        assert.equal(s.observedCacheReads,0)
        assert.equal(s.policy.cfg.regime,next===model ? 'known_cloud' : 'unlisted_cloud')
        assert.deepEqual(s.policy.cfg.rates,next===model ? [2.5,0.25,15] : [1,0.05,5])
        assert.equal(s.policy.cfg.usableWindow,247500)
      }
      const {sent,s} = await send(historyAt(64999,format),wire,report(next,64999))
      assert.equal(s.proxy.effectiveTokens,64999)
      assert.equal(s.proxy.authorization,undefined)
      assert.doesNotMatch(sent.at(-1).content,/urgent/)
      assert.equal(s.policy.cfg.lambda,next===model ? 1 : 3)
      assert.equal(s.policy.cfg.fidelityContract,next===qwen)
    })
  }

  for (const ceiling of [244800,65000]) for (const source of ['hook','request','canonical hook','alias hook']) {
    test(format+' '+(stream?'SSE':'JSON')+' keeps '+source+' ceiling '+ceiling+' on alias resolution',async t=>{
      const {hook,send} = telemetryFixture(t,format,'short',ceiling)
      const limits = ceiling===244800 ? {model_context_window:258400} : {model_auto_compact_token_limit:65000}
      const alias = {model:'work-alias',model_context_window:undefined}
      hook('SessionStart',{model:source==='canonical hook'?model:alias.model,...(source!=='request' && limits)})
      const usage = format==='input' ? {input_tokens:measure([now],format)} : {prompt_tokens:measure([now],format)}
      const wire = source==='alias hook' ? {...alias,model} : alias
      const reply = {model,usage}
      const event = format==='input' ? {type:'response.completed',response:reply} : {choices:[],...reply}
      const first = await send([now],{...wire,stream,...(source==='request' && limits)},stream ? [event] : reply)
      assert.equal(first.s.model,model)
      assert.equal(first.s.proxy.requestedModel,wire.model)
      assert.equal(first.s.modelAliases?.[alias.model],wire.model===model ? undefined : model)
      assert.equal(usableWindow(first.s),ceiling)
      const {s,sent} = await send(historyAt(ceiling-1,format),wire)
      assert.equal(s.policy.cfg.usableWindow,ceiling)
      assert.equal(s.proxy.authorization?.mode,'urgent')
      assert.match(sent.at(-1).content,/urgent/)
    })
  }
}

for (const format of ['input','messages']) for (const type of ['token_count','event_msg']) {
  test(format+' enriches sparse live reports from matching '+type+' IDs once',t=>{
    const {append,hook,current} = telemetryFixture(t,format,'short',244800)
    let total = 0
    for (let i=0;i<3;i++) {
      const ids = {model:'unlisted',turn_id:'turn-'+i,request_id:'request-'+i,response_id:'response-'+i}
      const counts = {input_tokens:50000+i,output_tokens:123}
      const usage = {...counts,cached_input_tokens:40120+i,reasoning_output_tokens:41+i}
      append(type,{...ids,...(type==='event_msg' && {type:'token_count'}),info:{last_token_usage:usage}})
      const token_usage = format==='input' ? counts : {prompt_tokens:50000+i,completion_tokens:123}
      const report = {...ids,token_usage}
      hook('PostModelRequest',report)
      hook('PostModelRequest',report)
      const s = current()
      total += usage.cached_input_tokens
      assert.deepEqual(s.usage,usage)
      assert.equal(s.observedCacheReads,total)
      assert.equal(s.observedRequests,i+1)
      assert.equal(s.samples,i+1)
      assert.equal(s.steps,i+1)
      assert.equal(s.policy.cfg.regime,'unlisted_cloud')
      assert.equal(s.policy.cfg.lambda,2)
    }
  })
}

test('live limits without a model bind to the first model and survive aliases',t=>{
  const {append,hook,current} = telemetryFixture(t,'input','short',244800)
  hook('SessionStart',{model_context_window:258400,model_auto_compact_token_limit:65000})
  hook('PreToolUse',{model:'first'})
  assert.equal(current().liveSettingsModel,'first')
  append('turn_context',{model_context_window:950000,model_auto_compact_token_limit:245000})
  hook('PreToolUse',{model:'provider/FIRST'})
  assert.equal(usableWindow(current()),65000)
  hook('PreToolUse',{model:'next'})
  assert.equal(current().liveSettingsModel,undefined)
  assert.equal(current().window,undefined)
  assert.equal(current().reportedAutoCompactLimit,undefined)
})

test('ignoring stale usage does not hide a separate model switch in the same read',t=>{
  const {append,hook,current} = telemetryFixture(t,'input','short',244800)
  hook('PostModelRequest',{model,request_id:'current',model_context_window:258400,token_usage:{input_tokens:50000}})
  append('token_count',{model:'old',model_auto_compact_token_limit:42000,last_token_usage:{input_tokens:75}})
  append('turn_context',{model:'new',model_auto_compact_token_limit:65000})
  hook('PreToolUse')
  const s = current()
  assert.equal(s.latest,50000)
  assert.equal(s.model,'new')
  assert.equal(usableWindow(s),65000)
})

test('a delayed row across a prompt cannot replace live usage without a matching new request',t=>{
  const {append,hook,current} = telemetryFixture(t,'input','short',65000)
  const report = {request_id:'first',turn_id:'now',token_usage:{input_tokens:64999}}
  hook('PostModelRequest',report)
  hook('UserPromptSubmit',{turn_id:'next',prompt:'continue'})
  append('token_count',{turn_id:'old',last_token_usage:{input_tokens:75}})
  hook('PreToolUse',{turn_id:'next'})
  assert.equal(current().latest,64999)
  hook('PostModelRequest',report)
  assert.equal(current().steps,1)
  append('token_count',{request_id:'new',last_token_usage:{input_tokens:72000}})
  hook('PreToolUse',{request_id:'new'})
  assert.equal(current().latest,72000)
  assert.equal(current().steps,2)
})

for (const id of ['requestId','responseId']) {
  test(id+' joins only matching details, preserving explicit zero and earlier breakdowns',t=>{
    const {append,hook,current} = telemetryFixture(t,'input','short',65000)
    const ids = {requestId:'live-request',responseId:'live-response'}
    const counts = {input_tokens:50000,output_tokens:123}
    const details = {...counts,input_tokens_details:{cached_tokens:40120},output_tokens_details:{reasoning_tokens:41}}
    const row = (fields,usage)=>append('token_count',{info:{...fields,last_token_usage:usage}})
    row({...ids,[id]:'another'},details)
    const token_usage = id==='requestId' ? {...counts,reasoning_tokens:0} : {...counts,cached_tokens:0}
    hook('PostModelRequest',{...ids,token_usage})
    assert.equal(current().observedCacheReads,0)
    assert.equal(current().usage.reasoning_output_tokens,0)
    row({[id]:ids[id]},details)
    hook('PreToolUse')
    row(ids,counts)
    hook('PostModelRequest',{...ids,token_usage:counts})
    const s = current()
    assert.equal(s.steps,1)
    assert.equal(s.samples,1)
    assert.equal(s.observedCacheReads,id==='requestId'?40120:0)
    assert.equal(s.usage.cached_input_tokens,s.observedCacheReads)
    assert.equal(s.usage.reasoning_output_tokens,id==='responseId'?41:0)
    assert.ok(!JSON.stringify(s).includes('live-request'))
  })
}

test('a model-only hook cannot transfer the prior model’s live limits to the next rollout row',t=>{
  const {hook,append,current} = telemetryFixture(t,'input','short',244800)
  hook('SessionStart',{model:'large',model_context_window:950000,model_auto_compact_token_limit:245000})
  append('turn_context',{model:'provider/LARGE',model_context_window:258400,model_auto_compact_token_limit:65000})
  hook('PreToolUse')
  assert.equal(usableWindow(current()),245000)
  hook('PreToolUse',{model})
  append('turn_context',{model,model_context_window:258400})
  hook('PreToolUse')
  assert.equal(current().reportedAutoCompactLimit,undefined)
  assert.equal(usableWindow(current()),244800)
})

test('rollout settings advance by row without replaying old fields or replacing live limits',t=>{
  const {home} = fixture(t,'input')
  const session_id = 'cursor', transcript_path = join(home,'sessions','rollout-cursor.jsonl')
  fs.mkdirSync(join(home,'sessions'))
  const append = (type,payload)=>fs.appendFileSync(transcript_path,JSON.stringify({type,payload})+'\n')
  const hook = fields=>handle(home,{session_id,transcript_path,hook_event_name:'PreToolUse',...fields})
  const stale = {model_context_window:950000,model_auto_compact_token_limit:245000}
  append('session_meta',{id:session_id,...stale})
  hook()
  assert.equal(usableWindow(state(home,session_id)),245000)
  append('turn_context',{model:'previous',model_context_window:258400,model_auto_compact_token_limit:200000})
  hook()
  assert.equal(usableWindow(state(home,session_id)),200000)
  hook({model,model_context_window:261250,model_auto_compact_token_limit:65000})
  append('response_item',{text:'unrelated'})
  hook()
  assert.equal(state(home,session_id).model,model)
  append('turn_context',stale)
  append('event_msg',{type:'token_count',info:{...stale,last_token_usage:{input_tokens:64999}}})
  const result = hook()
  const current = state(home,session_id)
  assert.equal(current.window,261250)
  assert.equal(usableWindow(current),65000)
  assert.equal(current.latest,64999)
  assert.equal(current.samples,1)
  assert.match(result.hookSpecificOutput.additionalContext,/checkpoint/)
})

test('raw config still uses reported context and a new config limit replaces a rollout fallback',t=>{
  const {home} = fixture(t,'input')
  const session_id = 'refresh', transcript_path = join(home,'sessions','rollout-refresh.jsonl')
  const config = join(home,'config.toml')
  const hook = ()=>handle(home,{session_id,transcript_path,hook_event_name:'PreToolUse'})
  fs.writeFileSync(config,'model_context_window=1000000\n')
  fs.mkdirSync(join(home,'sessions'))
  fs.writeFileSync(transcript_path,[
    {type:'session_meta',payload:{id:session_id}},
    {type:'turn_context',payload:{model_context_window:258400,model_auto_compact_token_limit:65000}}
  ].map(row=>JSON.stringify(row)).join('\n')+'\n')
  hook()
  assert.equal(usableWindow(state(home,session_id)),65000)
  fs.appendFileSync(config,'model_auto_compact_token_limit=943718\n')
  hook()
  assert.equal(usableWindow(state(home,session_id)),244800)
  fs.appendFileSync(transcript_path,JSON.stringify({type:'token_count',payload:{model_auto_compact_token_limit:65000}}))
  hook()
  assert.equal(usableWindow(state(home,session_id)),244800)
})

test('a trusted project base_url cannot turn a home loopback endpoint into a metered route',async t=>{
  const {home,proxy} = fixture(t,'input')
  const cwd = join(home,'project'), send = proxy('alias',cloud)
  fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
  fs.writeFileSync(join(home,'config.toml'),'openai_base_url="http://127.0.0.1:8000/v1"\n[projects.'+JSON.stringify(cwd)+']\ntrust_level="trusted"')
  fs.writeFileSync(join(cwd,'.codex','config.toml'),'base_url="https://example.org"\nmodel_context_window=275000')
  handle(home,{session_id:'alias',hook_event_name:'SessionStart',cwd})
  const items = historyAt(150000,'input')
  for (const content of ['go0','go1']) {
    const {s} = await send([items[0],{...now,content}])
    assert.equal(s.configWindow,275000)
    assert.equal(s.policy.cfg.regime,'local')
    assert.equal(s.policy.rentDone,0)
    assert.equal(s.proxy.authorization,undefined)
  }
})

for (const format of ['input','messages']) {
  test(format+' brakes before the model cap even with a configured million-token window',async t=>{
    const {home,proxy} = fixture(t,format)
    fs.writeFileSync(join(home,'config.toml'),'model_context_window=1_000_000\nmodel_auto_compact_token_limit=943_718')
    const {sent,s} = await proxy('clamped')(historyAt(244799,format))
    assert.equal(s.configWindow,1000000)
    assert.equal(s.window,258400)
    assert.equal(s.autoCompactLimit,943718)
    assert.equal(s.policy.cfg.usableWindow,244800)
    assert.equal(s.policy.est.prevLatest,244799)
    assert.equal(s.proxy.authorization.mode,'urgent')
    assert.match(sent.at(-1).content,/urgent/)
  })

  test(format+' openai_base_url keeps local routes unmetered at 150K even with explicit rates',async t=>{
    const {home,proxy} = fixture(t,format)
    const history = historyAt(150000,format)
    for (const [i,host] of ['127.0.0.1',[192,168,1,3].join('.'),'vllm'].entries()) {
      const id = 'endpoint'+i, send = proxy(id,cloud)
      const profile = i ? 'profile="work"\nopenai_base_url="https://example.org"\n[profiles.work]\n' : ''
      fs.writeFileSync(join(home,'config.toml'),profile+'openai_base_url="http://'+host+':8000/v1"')
      if (i) state(home,id,s=>{s.explicitRates=[2.5,0.25,15]})
      for (let n=0;n<3;n++) {
        const items = [...history.slice(0,-1),{...now,content:'go'+n}]
        const {sent,s} = await send(items)
        assert.equal(s.proxy.wireTokens,150000)
        assert.equal(s.policy.cfg.regime,'local')
        assert.deepEqual(s.policy.cfg.rates,[10,1,25])
        assert.equal(s.policy.cfg.cliff,undefined)
        assert.equal(s.policy.rentDone,0)
        assert.deepEqual(sent,items)
        assert.ok(!JSON.stringify(s).includes(host))
      }
    }
  })

  test(format+' only home selects profile and provider while a trusted project can lower the cap',async t=>{
    const {home,proxy} = fixture(t,format)
    const id = 'selection', cwd = join(home,'project')
    fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
    fs.writeFileSync(join(home,'config.toml'),[
      'profile="work"','model_context_window=500000','[profiles.work]','model_provider="ollama"',
      'model_auto_compact_token_limit=100000','[profiles.other]','model_provider="openai"',
      'model_auto_compact_token_limit=400000','[projects.'+JSON.stringify(cwd)+']','trust_level="trusted"'
    ].join('\n'))
    const config = join(cwd,'.codex','config.toml')
    const overrides = 'profile="other"\nmodel_provider="openai"\n[profiles.work]\nmodel_provider="openai"'
    fs.writeFileSync(config,overrides)
    state(home,id,s=>applyHostConfig(home,s,cwd))
    const send = proxy(id,cloud)
    const {s} = await send(historyAt(99999,format),{model_context_window:475000})
    assert.equal(s.policy.cfg.regime,'local')
    assert.equal(s.policy.cfg.usableWindow,100000)
    assert.equal(s.proxy.authorization.mode,'urgent')
    fs.writeFileSync(config,'model_auto_compact_token_limit=80000\n'+overrides)
    assert.equal(readHostConfig(home,cwd).provider,'ollama')
    assert.equal((await send([answer('past'),now])).s.policy.cfg.usableWindow,80000)
  })

  test(format+' retains the lower home or trusted project cap through upstream reports and refresh',async t=>{
    const {home,proxy} = fixture(t,format)
    const cwd = join(home,'project')
    fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
    const cap = 'model_auto_compact_token_limit=128_000'
    for (const id of ['home','trusted']) {
      const layer = id==='home' ? cap : '[projects.'+JSON.stringify(cwd)+']\ntrust_level="trusted"'
      fs.writeFileSync(join(home,'config.toml'),'model_context_window=272000\n'+layer)
      if (id==='trusted') fs.writeFileSync(join(cwd,'.codex','config.toml'),cap)
      state(home,id,s=>applyHostConfig(home,s,cwd))
      const send = proxy(id)
      const {s} = await send([answer('old'),now],{},{model_auto_compact_token_limit:245000})
      assert.equal(usableWindow(s),128000)
      assert.equal(s.configuredAutoCompactLimit,128000)
      assert.equal(s.reportedAutoCompactLimit,245000)
      const next = await send([answer('w'.repeat(511800)),now])
      assert.equal(next.s.autoCompactLimit,128000)
      assert.equal(next.s.policy.cfg.usableWindow,128000)
      assert.equal(next.s.policy.est.prevLatest,127968)
      assert.match(next.sent.at(-1).content,/urgent/)
      const lower = await send([answer('old'),now],{},{model_auto_compact_token_limit:110000})
      assert.equal(usableWindow(lower.s),110000)
      assert.equal(lower.s.proxy.overrides.ceiling,110000)
    }
  })

  test(format+' named runtimes accrue no rent and stay quiet through request three',async t=>{
    const {proxy} = fixture(t,format)
    for (const scheme of ['https','http']) for (const host of ['ollama','vllm','lmstudio']) {
      const send = proxy(scheme+host,scheme+'://'+host+':9090/v1')
      const history = [answer('h'.repeat(160000)),now]
      for (let i=1;i<=3;i++) {
        history.push(answer('step '+i))
        const {sent,s} = await send(history)
        assert.equal(s.proxy.localUpstream,true)
        assert.equal(s.policy.cfg.regime,'local')
        assert.deepEqual(s.policy.cfg.rates,[10,1,25])
        assert.equal(policy(s).cfg.rentCost(),0)
        assert.equal(s.policy.rentDone,0)
        assert.equal(s.notices ?? 0,0)
        assert.deepEqual(sent,history)
        if (i===3) assert.equal(s.proxy.wireTokens,40051)
      }
    }
  })

  const terminals = format==='input' ? [
    ['response.completed'],['response.failed'],
    ['response.incomplete','LF','\n'],['response.incomplete','CRLF','\r\n'],['response.incomplete','CR-only','\r'],
    ['response.incomplete','BOM + LF','\n','\uFEFF'],
    ['response.incomplete','mixed-case MIME','\n','','Text/Event-Stream; charset=utf-8']
  ] : [['chat']]
  for (const [terminal,form='',eol='\r\n',bom='',mime] of terminals) for (const [kind,estimate,measured,warmups] of [
    ['done',89029,87029,1],['cliff',261029,259029,0],['lambda',250000,250000,2],['zero',150000,150000,1]
  ]) {
    test(format+' revokes '+kind+' before forwarding '+terminal+' SSE'+(form && ' '+form)+' and counts usage once',async t=>{
      const {home,proxy} = fixture(t,format)
      const send = proxy(kind,cloud)
      const settings = {model:kind==='lambda'?'unlisted':model,model_context_window:950000}
      const items = historyAt(estimate,format)
      for (let n=0;n<warmups;n++) {
        const prior = [items[0],{...now,content:'go'+n}]
        assert.deepEqual((await send(prior,settings,{model:settings.model})).sent,prior)
      }
      const stream = new PassThrough()
      stream.mime = mime
      const {s:before,forward,done} = await send(items,{...settings,stream:true},stream)
      assert.equal(before.proxy.authorization.mode,kind==='cliff'?'cliff':'done')
      assert.equal(before.proxy.effectiveTokens,estimate)
      if (kind==='lambda') assert.equal(before.policy.cfg.lambda,2)
      const chat = format==='messages'
      const usage = {[chat?'prompt_tokens':'input_tokens']:measured+before.proxy.noticeTokens}
      const data = {model:settings.model,usage,...(kind==='zero' && {cost:{input:0,output:0}})}
      const event = chat ? {choices:[],...data} : {type:terminal,response:data}
      const prefix = chat ? 'data: {"choices":[{"finish_reason":"stop"}]}\n\n'
        : bom || 'data: {"type":"response.output_item.done"}'+eol+eol+'event: '+terminal+eol
      const partial = await forward(prefix+'data: '+JSON.stringify(event).slice(0,-1))
      assert.equal(partial.samples ?? 0,warmups)
      const atWrite = await forward('}'+eol+eol)
      assert.equal(atWrite.latest,measured+before.proxy.noticeTokens)
      assert.equal(atWrite.observedRequests,warmups+1)
      assert.equal(atWrite.proxy.authorization,undefined)
      assert.equal(atWrite.outstanding,undefined)
      if (kind==='lambda') assert.equal(policy(atWrite).cfg.lambda,3)
      if (kind==='zero') assert.equal(atWrite.policy.cfg.regime,'local')
      assert.throws(()=>context(home,kind,{action:'replace',source:'policy',start_id:before.proxy.nodes[0].id,text:'stale'}),
        {appliedToHistory:false})
      assert.equal(state(home,kind).edits,undefined)
      assert.deepEqual(vault(home,kind).list(),[])
      stream.end('data: [DONE]\n\n')
      await done
      const end = state(home,kind)
      assert.equal(end.samples,warmups+1)
      assert.equal(end.observedRequests,warmups+1)
    })
  }

  test(format+' applies a separate terminal price before EOF without duplicating a confirmed usage sample',async t=>{
    const {home,proxy} = fixture(t,format)
    const send = proxy('split',cloud)
    const settings = {model_context_window:950000}
    const items = historyAt(150000,format)
    await send([items[0],{...now,content:'go0'}],settings)
    const stream = new PassThrough()
    const {s,forward,done} = await send(items,{...settings,stream:true},stream)
    const chat = format==='messages'
    const usage = {[chat?'prompt_tokens':'input_tokens']:150000+s.proxy.noticeTokens}
    const frame = data=>'data: '+JSON.stringify(chat ? data : {type:'response.completed',response:data})+'\n\n'
    const confirmed = await forward(frame({usage,...(chat && {choices:[{finish_reason:'stop'}]})}))
    assert.equal(confirmed.proxy.authorization.mode,'done')
    assert.equal(confirmed.samples,2)
    const priced = await forward(frame({cost:{input:0,output:0}}))
    assert.equal(priced.proxy.authorization,undefined)
    assert.equal(priced.policy.cfg.regime,'local')
    assert.equal(priced.samples,2)
    stream.end('data: [DONE]\n\n')
    await done
    assert.equal(state(home,'split').observedRequests,2)
  })

  test(format+' honors zero request pricing over a catalog response unless explicitly metered',async t=>{
    const {home,proxy} = fixture(t,format)
    const zero = {input:0,cacheRead:0,output:0}, catalog = {input:5,cacheRead:1,output:10}
    const items = [answer('old'),now]
    for (const mode of ['auto','flat','metered']) {
      process.env[modeKey] = mode
      const send = proxy(mode,cloud)
      state(home,mode,s=>{s.explicitRates=[5,1,10]})
      const data = {model,cost:catalog,usage:{input_tokens:100}}
      const event = format==='input' ? {type:'response.completed',response:data} : {choices:[],...data}
      for (const stream of [false,true]) {
        const {s} = await send(items,{model:'work-alias',cost:zero,stream},stream ? [event] : data)
        const metered = mode==='metered'
        assert.deepEqual(s.cost,metered ? catalog : zero)
        assert.equal(s.policy.cfg.regime,metered ? 'known_cloud' : mode==='flat' ? 'flat' : 'local')
        assert.deepEqual(s.policy.cfg.rates,metered ? [5,1,10] : [10,1,25])
        assert.equal(s.policy.cfg.cliff,metered ? 272000 : undefined)
        handle(home,{session_id:mode,hook_event_name:'PostModelRequest',cost:catalog})
        assert.deepEqual(state(home,mode).cost,s.cost)
      }
      const {s} = await send(items,{model:'work-alias'},data)
      assert.deepEqual(s.cost,catalog)
      if (mode==='auto') assert.equal(s.policy.cfg.regime,'known_cloud')
    }
  })

  for (const source of ['request','response']) {
    test(format+' retains '+source+' zero cost across work-alias responses without pricing notices',async t=>{
      const {home,proxy} = fixture(t,format)
      const send = proxy(source,cloud)
      const zero = {input:0,output:0}
      state(home,source,s=>{s.explicitRates=[3,0.1,5]})
      const items = historyAt(261029,format)
      for (let n=1;n<=3;n++) {
        items[1] = {...now,content:'go'+n}
        const settings = {model:'work-alias',model_context_window:950000,...(source==='request' && {cost:zero})}
        const data = {model,usage:{input_tokens:261029},...(source==='response' && {cost:zero})}
        const stream = n===2 && new PassThrough()
        const {sent,s:pending,done} = await send(items,settings,stream || data)
        if (stream) {
          const event = format==='input' ? {type:'response.completed',response:data} : {choices:[],...data}
          stream.end('data: '+JSON.stringify(event)+'\n\n')
          await done
          assert.equal(pending.policy.cfg.regime,'local')
          assert.deepEqual(pending.cost,zero)
        }
        const s = stream ? state(home,source) : pending
        assert.equal(s.model,model)
        assert.deepEqual(s.cost,zero)
        assert.equal(s.observedRequests,n)
        assert.equal(s.policy.cfg.regime,'local')
        assert.deepEqual(s.policy.cfg.rates,[10,1,25])
        assert.equal(s.policy.cfg.cliff,undefined)
        assert.equal(s.policy.rentDone,0)
        assert.equal(s.notices ?? 0,0)
        assert.deepEqual(sent,items)
      }
      const switched = await send([answer('past'),now],{model:'other'},{model:'other'})
      assert.equal(switched.s.cost,undefined)
      assert.equal(switched.s.policy.cfg.regime,'known_cloud')
      assert.deepEqual(switched.s.policy.cfg.rates,[3,0.1,5])
    })
  }

  test(format+' three uncached responses revoke the old lambda on identical replay',async t=>{
    const {home,proxy} = fixture(t,format)
    const id = 'lambda', send = proxy(id,cloud)
    const settings = {model:'unlisted',model_context_window:950000}
    const items = historyAt(250000,format)
    let last
    for (let n=1;n<=3;n++) {
      items[1] = {...now,content:'go'+n}
      last = await send(items,settings,{model:settings.model})
      assert.equal(last.s.observedRequests,n)
      assert.equal(last.s.observedCacheReads,0)
      assert.equal(last.s.steps,n)
    }
    assert.match(last.sent.at(-1).content,/done:/)
    assert.equal(last.s.policy.cfg.lambda,2)
    assert.equal(last.s.proxy.authorization,undefined)
    const retry = await send(items,settings,{model:settings.model})
    assert.equal(retry.s.steps,4)
    assert.equal(retry.s.policy.cfg.lambda,3)
    assert.equal(retry.s.proxy.authorization,undefined)
    assert.equal(retry.s.strikes,0)
    assert.deepEqual(retry.sent,items)
    assert.throws(()=>context(home,id,{action:'replace',source:'policy',start_id:last.s.proxy.nodes[0].id,text:null}),
      {appliedToHistory:false})
    assert.deepEqual(vault(home,id).list(),[])
  })

  for (const [mode,estimate,measured] of [['done',89029,87029],['cliff',261029,259029]]) {
    test(format+' rejects '+mode+' when measured occupancy drops below its trigger',async t=>{
      const {home,proxy} = fixture(t,format)
      const settings = {model_context_window:950000}
      const key = format==='input' ? 'input_tokens' : 'prompt_tokens'
      for (const overhead of [0,2000]) {
        const id = mode+overhead, send = proxy(id,cloud)
        const items = historyAt(estimate-overhead,format)
        state(home,id,s=>{
          s.model = model
          if (overhead) Object.assign(s,{latest:12000,latestWireTokens:10000})
          if (mode==='done') policy(s).rentDone = 1e9
        })
        const response = sent=>({usage:{[key]:measured+sent-measure(items,format)}})
        const {sent,s} = await send(items,settings,response)
        assert.equal(s.policy.est.prevLatest,estimate)
        assert.equal(s.latest-s.proxy.noticeTokens,measured)
        assert.equal(s.latestWireHistory,s.proxy.history)
        assert.equal(s.proxy.authorization,undefined)
        assert.match(sent.at(-1).content,new RegExp(mode+':'))
        const edit = {action:'replace',source:'policy',start_id:s.proxy.nodes[0].id,text:'old grant'}
        assert.throws(()=>context(home,id,edit),{appliedToHistory:false})
        assert.equal(state(home,id).edits,undefined)
        assert.deepEqual(vault(home,id).list(),[])
        const retry = await send(items,settings,response)
        assert.equal(retry.s.policy.est.prevLatest,measured)
        assert.equal(retry.s.proxy.authorization,undefined)
        assert.deepEqual(retry.sent,items)
      }
    })

    test(format+' rechecks the inclusive '+mode+' threshold at edit time without another request',async t=>{
      const {home,proxy} = fixture(t,format)
      const threshold = mode==='done' ? 88000 : 260000
      const items = historyAt(measured,format)
      for (const tokens of [threshold-1,threshold]) {
        const id = mode+tokens
        state(home,id,s=>{
          Object.assign(s,{model,latest:estimate})
          if (mode==='done') policy(s).rentDone = 1e9
        })
        const {s} = await proxy(id,cloud)(items,{model_context_window:950000},{usage:undefined})
        assert.equal(s.proxy.authorization.mode,mode)
        assert.equal(s.proxy.effectiveTokens,estimate)
        assert.equal(s.brakingMargin,12000)
        // Change the occupancy after issuance without running the response invalidator.
        state(home,id,current=>{current.latest=tokens})
        const edit = ()=>context(home,id,{action:'replace',source:'policy',start_id:s.proxy.nodes[0].id,text:'summary'})
        if (tokens===threshold) assert.equal(edit().appliedToHistory,true)
        else {
          assert.throws(edit,{appliedToHistory:false})
          assert.equal(state(home,id).proxy.authorization,undefined)
          assert.deepEqual(vault(home,id).list(),[])
        }
        assert.equal(state(home,id).steps,1)
      }
    })
  }

  test(format+' applies settings-only JSON and SSE without inventing usage or retaining URLs',async t=>{
    const {proxy} = fixture(t,format)
    const event = data=>format==='input' ? {type:'response.completed',response:data} : data
    const send = proxy('settings',cloud)
    const items = historyAt(95000,format)
    const first = await send(items,limit,{usage:undefined,model:undefined,model_auto_compact_token_limit:150000})
    assert.match(first.sent.at(-1).content,/urgent/)
    assert.equal(first.s.reportedAutoCompactLimit,150000)
    assert.equal(first.s.proxy.authorization,undefined)
    assert.equal(first.s.samples,undefined)
    const next = await send(items,{},[
      event({model_context_window:200000}),event({model:'unlisted'}),
      event({model_context_window:-1,model:42}),event({base_url:'http://127.0.0.1:8000/v1#private'}),
      event({model_provider:'openai'})
    ])
    assert.equal(next.s.window,200000)
    assert.equal(next.s.model,'unlisted')
    assert.equal(next.s.policy.cfg.regime,'local')
    assert.ok(!JSON.stringify(next.s).includes('private'))
    assert.equal(next.s.samples,undefined)
    assert.equal(next.s.latestWireTokens,undefined)
    const usage = format==='input' ? {input_tokens:87029} : {prompt_tokens:87029}
    const paired = await send(items,{model:'unlisted'},[event({usage}),event({cost:{input:2,output:11}})])
    assert.equal(paired.s.samples,1)
    assert.equal(paired.s.latestWireHistory,paired.s.proxy.history)
    assert.deepEqual(paired.s.cost,{input:2,output:11})
    assert.equal(paired.s.policy.cfg.regime,'local')
    const switched = await send(items,{},{usage:undefined})
    assert.equal(switched.s.latestWireHistory,undefined)
    assert.equal(switched.s.policy.est.prevLatest,95000)
    assert.equal(switched.s.policy.cfg.regime,'known_cloud')
    assert.equal(switched.s.samples,1)
    const observer = usageObserver(true)
    for (const row of [{model:''},{model_context_window:0},{model_auto_compact_token_limit:1.5},{cost:{input:0}}])
      observer.push(Buffer.from('data: '+JSON.stringify(event(row))+'\n\n'))
    assert.equal(observer.finish(),undefined)
  })

  test(format+' MCP returns structured guidance for mixed read and edit fields without echoing input',async t=>{
    const {home,proxy} = fixture(t,format)
    const id = 'directions', {s} = await proxy(id)([answer('past'),now])
    const changes = [{start_id:s.proxy.nodes[0].id,text:'private'}]
    const cases = [
      [{action:'fold',queries:['private']},/requires "changes"/],
      [{action:'replace',changes,query:'private'},/Omit "query"/],
      [{action:'find',query:'private',changes},/Omit "changes"/],
      [{action:'read',target:'private',text:null},/Omit "text"/]
    ]
    const results = mcpCalls(home,id,[...cases.map(([args])=>args),{action:'private',changes}])
    for (const [i,[,expected]] of cases.entries()) {
      const result = results[i]
      assert.equal(result.isError,true)
      assert.equal(result.structuredContent.appliedToHistory,false)
      assert.equal(result.structuredContent.code,'EINVAL')
      assert.match(result.structuredContent.error,expected)
      assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
    }
    assert.doesNotMatch(JSON.stringify(results),/private/)
    assert.deepEqual(state(home,id),s)
    assert.deepEqual(vault(home,id).list(),[])
  })

  test(format+' reevaluates identical history immediately when paired usage crosses the braking line',async t=>{
    const {home,proxy} = fixture(t,format)
    const id = 'pressure', send = proxy(id)
    const items = [answer('x'.repeat(330000)),now]
    const usage = format==='input' ? {input_tokens:98000} : {prompt_tokens:98000}
    const first = await send(items,limit,{usage})
    assert.equal(first.s.policy.est.prevLatest,82518)
    assert.equal(first.s.latest,98000)
    assert.equal(first.s.steps,1)
    assert.deepEqual(first.sent,items)
    const retry = await send(items,limit,{usage})
    assert.equal(retry.s.proxy.snapshot,first.s.proxy.snapshot)
    assert.notEqual(retry.s.proxy.fingerprint,first.s.proxy.fingerprint)
    assert.equal(retry.s.steps,2)
    assert.equal(retry.s.policy.est.prevLatest,98000)
    assert.equal(retry.s.proxy.authorization.mode,'urgent')
    assert.match(retry.sent.at(-1).content,/urgent/)
    const start_id = retry.s.proxy.nodes[0].id
    assert.equal(context(home,id,{action:'replace',start_id,text:'done'}).appliedToHistory,true)
  })

  test(format+' confirming the estimated wire keeps the grant and counts a rejected attempt only once',async t=>{
    const {home,proxy} = fixture(t,format)
    const id = 'confirmed', send = proxy(id)
    const items = [answer('x'.repeat(380000)),now]
    const first = await send(items,limit)
    assert.equal(first.s.proxy.authorization.mode,'urgent')
    assert.ok(first.s.latest>first.s.proxy.wireTokens)
    const retry = await send(items,limit)
    assert.deepEqual(retry.sent,items)
    assert.equal(retry.s.latestWireTokens,95018)
    assert.equal(retry.s.steps,1)
    assert.deepEqual(retry.s.proxy.authorization,first.s.proxy.authorization)
    assert.throws(()=>context(home,id,{action:'replace',start_id:'unknown',text:null}),/Unknown start_id/)
    const next = await send([...items,answer('more work')],limit)
    assert.equal(next.s.strikes,1)
  })

  test(format+' omitted source cannot redeem a revoked grant, even on a second attempt',async t=>{
    const {home,proxy} = fixture(t,format)
    const id = 'revoked', send = proxy(id,cloud)
    const history = [answer('h'.repeat(160000)),now]
    for (let i=1;i<=2;i++) {
      history.push(answer('step '+i))
      assert.deepEqual((await send(history)).sent,history)
    }
    history.push(answer('step 3'))
    const {sent,s} = await send(history,{},{cost:{input:0,cacheRead:0,output:0}})
    assert.match(sent.at(-1).content,/done:/)
    assert.equal(s.policy.cfg.regime,'local')
    assert.equal(s.proxy.authorization,undefined)
    const edit = {action:'replace',start_id:s.proxy.nodes[0].id,text:null}
    const rejected = {message:/Policy boundary/,appliedToHistory:false}
    for (let i=0;i<2;i++) {
      assert.throws(()=>context(home,id,edit),rejected)
      const after = state(home,id)
      assert.equal(after.proxy.snapshot,s.proxy.snapshot)
      assert.equal(after.edits,undefined)
      assert.deepEqual(vault(home,id).list(),[])
    }
    assert.deepEqual((await send(history)).sent,history)
    assert.throws(()=>context(home,id,edit),rejected)
    assert.equal(context(home,id,{...edit,source:'manual'}).appliedToHistory,true)
    const fresh = await proxy('fresh')([answer('past'),now])
    const start_id = fresh.s.proxy.nodes[0].id
    assert.throws(()=>context(home,'fresh',{...edit,start_id}),rejected)
  })

  test(format+' rebases the folded history against the sent wire including the one-time notice',async t=>{
    const {home,proxy} = fixture(t,format)
    const history = [answer('x'.repeat(32000)),answer('w'.repeat(351640)),now]
    for (const overhead of [0,100]) {
      const id = 'fold'+overhead, send = proxy(id)
      const response = overhead ? {usage:{input_tokens:96025+overhead}} : {}
      const {sent,s} = await send(history,limit,response)
      assert.equal(s.proxy.wireTokens,95937)
      assert.match(sent.at(-1).content,/urgent/)
      assert.equal(measure(sent,format),96025)
      assert.equal(s.latestWireTokens,96025)
      assert.equal(s.latest,96025+overhead)
      context(home,id,{action:'fold',source:'policy',start_id:s.proxy.nodes[0].id,text:'done'})
      const after = await send(history,limit)
      assert.equal(after.s.proxy.wireTokens,87965)
      assert.equal(after.s.policy.est.prevLatest,87965+overhead)
      assert.equal(after.s.brakingMargin,12000)
      assert.equal(after.sent.at(-1).content.includes('live_compact_notice'),overhead>0)
      assert.equal(after.s.latestWireTokens,measure(after.sent,format))
    }
  })

  test(format+' a separate MCP process validates against the live proxy settings',async t=>{
    const {home,proxy} = fixture(t,format)
    const env = {...process.env}
    for (const [mode,cap,preset,regime] of [
      ['flat','','latest','flat'],['local','','latest','local'],
      ['auto','55k','latest','known_cloud'],['auto','','experimental','known_cloud']
    ]) {
      process.env[modeKey] = mode
      process.env[capKey] = cap
      process.env.PENRO_PRESET = preset
      const id = mode+preset+cap
      const items = [answer('x'.repeat(cap ? 200000 : 380000)),now]
      const {s} = await proxy(id,cloud)(items,limit)
      const ceiling = cap ? 55000 : 100000
      assert.equal(s.proxy.authorization.mode,'urgent')
      const child = preset==='experimental' ? {...env,[modeKey]:'flat',[capKey]:'45k',PENRO_PRESET:'paper-v1'} : env
      const [stats,receipt] = mcpReplace(home,id,s,child)
      assert.equal(stats.usableWindow,ceiling)
      assert.equal(stats.preset,preset)
      assert.equal(receipt.appliedToHistory,true)
      const saved = state(home,id)
      assert.equal(saved.replacements,1)
      assert.equal(saved.policy.cfg.preset,preset)
      assert.equal(saved.policy.cfg.regime,regime)
      assert.equal(saved.policy.cfg.usableWindow,ceiling)
      assert.deepEqual(saved.proxy.overrides,{billingMode:mode,usableWindow:cap ? 55000 : 0,preset,ceiling})
    }
  })

  test(format+' MCP refreshes the proxy project when no hook has reported a working directory',async t=>{
    const {home,proxy} = fixture(t,format)
    const id = 'project', cwd = join(home,'trusted')
    fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
    fs.writeFileSync(join(home,'config.toml'),'[projects.'+JSON.stringify(cwd)+']\ntrust_level="trusted"')
    fs.writeFileSync(join(cwd,'.codex','config.toml'),'model_auto_compact_token_limit=55000')
    const location = t.mock.method(process,'cwd',()=>cwd)
    const {s} = await proxy(id)([answer('x'.repeat(200000)),now],limit)
    location.mock.restore()
    assert.equal(s.proxy.authorization.mode,'urgent')
    const [stats,receipt] = mcpReplace(home,id,s)
    assert.equal(stats.usableWindow,55000)
    assert.equal(receipt.appliedToHistory,true)
    assert.equal(state(home,id).policy.cfg.usableWindow,55000)
  })

  test(format+' a tighter host cap revokes a grant even with a saved proxy window',async t=>{
    const {home,proxy} = fixture(t,format)
    process.env[capKey] = '55k'
    const id = 'refresh'
    const {s} = await proxy(id)([answer('x'.repeat(200000)),now],limit)
    assert.equal(s.proxy.authorization.mode,'urgent')
    fs.writeFileSync(join(home,'config.toml'),'model_auto_compact_token_limit=50000')
    const edit = {action:'replace',start_id:s.proxy.nodes[0].id,text:'done'}
    for (let i=0;i<2;i++) assert.throws(()=>context(home,id,edit),{appliedToHistory:false})
    const after = state(home,id)
    assert.equal(usableWindow(after),50000)
    assert.equal(after.proxy.overrides.ceiling,50000)
    assert.equal(after.proxy.authorization,undefined)
    assert.equal(after.edits,undefined)
  })
}

for (const format of ['input','messages']) for (const named of [true,false]) {
  test(format+' merges coalesced '+(named?'paired':'anonymous')+' SSE usage before forwarding',async t=>{
    const {home,proxy} = fixture(t,format)
    const send = proxy('frames',cloud)
    for (let i=0;i<3;i++) {
      const stream = new PassThrough()
      const {forward,done} = await send(historyAt(50000+i,format),
        {model:'unlisted',stream:true,...(named && {request_id:'q'+i})},stream)
      const frame = usage=>{
        const data = {model:'unlisted',usage,...(named && {id:'r'+i})}
        return 'data: '+JSON.stringify(format==='input' ? {type:'response.completed',response:data} :
          {choices:[],...data})+'\n\n'
      }
      const first = format==='input' ? {input_tokens:50000+i,output_tokens:123} :
        {prompt_tokens:50000+i,completion_tokens:123}
      const second = format==='input' ? {input_tokens:50001+i} : {prompt_tokens:50001+i}
      const s = await forward(frame({...first,cached_tokens:40120+i,reasoning_tokens:41+i})+frame(second))
      stream.end('data: [DONE]\n\n')
      await done
      assert.deepEqual(s.usage,{input_tokens:50001+i,output_tokens:123,
        cached_input_tokens:40120+i,reasoning_output_tokens:41+i})
    }
    const s = state(home,'frames')
    assert.equal(s.samples,3)
    assert.equal(s.steps,3)
    assert.equal(s.observedCacheReads,120363)
    assert.equal(policy(s).cfg.lambda,2)
  })

  test(format+' corrects '+(named?'paired':'anonymous')+' SSE usage on one wire request',async t=>{
    const {hook,send,current} = telemetryFixture(t,format,'short',65000)
    const stream = new PassThrough()
    const ids = named ? {requestId:'wire-request',responseId:'wire-response'} : {}
    hook('PostModelRequest',ids)
    const {forward,done} = await send(historyAt(50000,format),{stream:true,request_id:ids.requestId},stream)
    const frame = usage=>{
      const data = {id:ids.responseId,model,usage}
      return 'data: '+JSON.stringify(format==='input'?{type:'response.completed',response:data}:data)+'\n\n'
    }
    await forward(frame({input_tokens:50000,cached_tokens:40121,reasoning_tokens:42}))
    const second = await forward(frame({input_tokens:50001}))
    stream.end('data: [DONE]\n\n')
    await done
    assert.equal(second.latest,50001)
    const s = current()
    assert.equal(s.samples,1)
    assert.equal(s.observedRequests,1)
    assert.equal(s.observedCacheReads,40121)
    assert.equal(s.usage.reasoning_output_tokens,42)
    assert.equal(s.steps,1)
    assert.ok(!JSON.stringify(s).includes('wire-request'))
    assert.ok(!JSON.stringify(s).includes('wire-response'))
  })
}

test('a confirmed switch keeps only the limits supplied with the new wire name',async t=>{
  const {hook,send} = telemetryFixture(t,'input','short',65000)
  hook('SessionStart',{model,model_context_window:261250,model_auto_compact_token_limit:65000})
  const next = 'qwen3-235b-a22b'
  const {s} = await send([now],{model:next,model_context_window:105000,model_auto_compact_token_limit:88000},
    {model:next})
  assert.equal(s.model,next)
  assert.equal(s.window,105000)
  assert.equal(s.reportedAutoCompactLimit,88000)
  assert.equal(usableWindow(s),88000)
})

for (const wire of ['work-alias','gpt-6.2']) {
  test('first wire ceiling before and after resolving '+wire,async t=>{
    const {hook,send,current} = telemetryFixture(t,'input','short',65000)
    hook('SessionStart',{model,model_auto_compact_token_limit:65000})
    const stream = new PassThrough()
    const {s,forward,done} = await send(historyAt(64999,'input'),
      {model:wire,model_context_window:undefined,stream:true},stream)
    const alias = wire==='work-alias'
    const ceiling = alias ? 65000 : 247500
    assert.equal(usableWindow(s),ceiling)
    assert.equal(s.proxy.authorization?.mode,alias ? 'urgent' : undefined)
    assert.equal(s.modelAliases?.[wire],undefined)
    const response = {model:alias ? model : wire,usage:{input_tokens:64999}}
    await forward('data: '+JSON.stringify({type:'response.completed',response})+'\n\n')
    stream.end('data: [DONE]\n\n')
    await done
    const confirmed = current()
    assert.equal(confirmed.ownerModel,response.model)
    assert.equal(confirmed.provisionalAlias,undefined)
    assert.equal(confirmed.modelAliases?.[wire],alias ? model : undefined)
    assert.equal(usableWindow(confirmed),ceiling)
  })
}
