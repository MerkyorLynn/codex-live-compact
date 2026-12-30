import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import fs from 'node:fs'
import {join} from 'node:path'
import {spawn,spawnSync} from 'node:child_process'
import {temp} from '../scripts/helpers.js'
import {startProxy,loopback,upstreamURL} from '../src/proxy.js'
import {project,wireGroups} from '../src/projection.js'
import {state,vault} from '../src/shadow.js'
import {context} from '../src/context.js'

const prompt = content=>({role:'user',content})
const answer = content=>({role:'assistant',content})
const large = 'evidence-'.repeat(10000)
const tools = (chat,id,output=large)=>chat ? [
  {role:'assistant',tool_calls:[{id,type:'function',function:{name:'mcp_search',arguments:'{}'}}]},
  {role:'tool',tool_call_id:id,content:output}
] : [{type:'function_call',name:'mcp_search',call_id:id,arguments:'{}'},
  {type:'function_call_output',call_id:id,output}]
const usage = {input_tokens:15102,input_tokens_details:{cached_tokens:14500},output_tokens:701,
  output_tokens_details:{reasoning_tokens:321}}
async function fixture(t,{guard='auto',home=temp(t),reportedUsage=usage}={}) {
  const requests=[]
  const upstream=http.createServer(async (req,res)=>{
    let text=''
    for await (const chunk of req) text+=chunk
    const body=JSON.parse(text)
    requests.push({url:req.url,body,text})
    if (body.model==='redirect') {
      res.writeHead(307,{location:'https://chatgpt.com'})
      return res.end()
    }
    const result={usage:reportedUsage,model:body.model}
    if (!body.stream) {
      res.setHeader('content-type','application/json')
      return res.end(JSON.stringify(result))
    }
    const event=body.messages ? {choices:[],usage:{prompt_tokens:4200,prompt_tokens_details:{cached_tokens:4000},
      completion_tokens:100}} : {type:'response.completed',response:result}
    res.setHeader('content-type','text/event-stream')
    const bytes=Buffer.from('data: {"text":"🙂"}\r\n\r\ndata: '+JSON.stringify(event)+'\r\n\r\ndata: [DONE]\n\n')
    res.write(bytes.subarray(0,16))
    setImmediate(()=>{res.write(bytes.subarray(16,65));setImmediate(()=>res.end(bytes.subarray(65)))})
  })
  upstream.listen(0,loopback)
  await once(upstream,'listening')
  const proxy=await startProxy({home,guard,upstream:'http://'+loopback+':'+upstream.address().port+'/v1'})
  assert.equal(proxy.address().address,loopback)
  const url='http://'+loopback+':'+proxy.address().port+'/v1/'
  t.after(()=>{if(proxy.listening)proxy.close(); upstream.close()})
  const send=async (items,{chat=false,id='alpha',status=200,extra={},headers={}}={})=>{
    const field=chat?'messages':'input'
    const route=chat?'chat/completions':'responses'
    const response=await fetch(url+route,{method:'POST',headers:{session_id:id,'content-type':'application/json',...headers},
      body:JSON.stringify({model:'gpt-6.3-astra',[field]:items,...extra})})
    const text=await response.text()
    assert.equal(response.status,status,text.slice(0,120))
    if (status!==200) return text
    if (extra.stream) { assert.match(text,/🙂/); assert.match(text,/\[DONE\]/) }
    const result=requests.at(-1)
    assert.equal(result.url,'/v1/'+route)
    return result.body[field]
  }
  const ctx=(action,args={})=>context(home,'alpha',{action,...args})
  return {home,proxy,send,ctx,requests}
}

for (const chat of [false,true]) {
  const label=chat?'Chat Completions':'Responses'
  test(label+' 90K completed span, recursive merge and null deletion on actual wire',async t=>{
    const {send,ctx,requests,home}=await fixture(t)
    const items=[prompt('prior'),answer(large),prompt('second'),answer('second details'),prompt('current')]
    await send(items,{chat})
    const before=Buffer.byteLength(requests.at(-1).text)
    assert.ok(before>90000)
    const groups=ctx('map').groups
    const commit=ctx('replace',{source:'manual',changes:[
      {start_id:groups[0].id,end_id:groups[1].id,text:'first summary'},
      {start_id:groups[2].id,end_id:groups[3].id,text:'second summary'}]})
    assert.equal(commit.appliedToHistory,true)
    const wire=await send(items,{chat})
    const after=Buffer.byteLength(requests.at(-1).text)
    t.diagnostic(label+' wire bytes '+before+' -> '+after)
    assert.ok(after<3000)
    assert.match(wire[0].content,/<penro_directory>/)
    const body=vault(home,'alpha').get(commit.target).body.toString()
    assert.match(body,/@@continued/)
    assert.match(body,/@@json-layout/)
    const [a,b]=ctx('map').groups
    assert.throws(()=>ctx('replace',{changes:[{start_id:a.id,text:'bad',correction:true}]}),/experimental/)
    ctx('preset',{preset:'experimental'})
    ctx('replace',{source:'manual',changes:[{start_id:a.id,text:'extra constraint',correction:true}]})
    const corrected=await send(items,{chat})
    assert.match(corrected[0].content,/first summary[\s\S]*Factual correction: extra constraint/)
    const [a2,b2]=ctx('map').groups
    const merged=ctx('fold',{source:'manual',changes:[{start_id:a2.id,text:null},{start_id:b2.id,text:'combined'}]})
    assert.equal(merged.changes[0].replacement,null)
    const projected=await send(items,{chat})
    assert.equal(projected.length,2)
    assert.match(projected[0].content,/combined/)
    vault(home,'alpha').put('ingress:'+'a'.repeat(32),'hit\n'.repeat(25),{inline:10})
    const found=ctx('find',{query:'hit'})
    assert.equal(found.hits.length,20)
    assert.equal(found.truncated,true)
    assert.match(found.narrowingHint,/20 matches/)
    ctx('preset',{preset:'latest'})
    assert.deepEqual(projected.at(-1),items.at(-1))
    assert.deepEqual(await send(items,{chat,id:'beta'}),items)
    const changed=[prompt('different'),...items.slice(1)]
    assert.deepEqual(await send(changed,{chat}),changed)
    assert.equal(items[1].content.length,90000)
  })
  test(label+' wire offload, active pair edit, SSE usage, freeze and restart',async t=>{
    const {send,ctx,home,proxy}=await fixture(t)
    const items=[prompt('work'),...tools(chat,'call'),answer('next')]
    const first=await send(items,{chat,extra:{stream:true}})
    const sample=first[2].output ?? first[2].content
    const target=sample.match(/ingress:[a-f0-9]{32}/)[0]
    assert.equal(vault(home,'alpha').get(target).body.toString(),large)
    assert.ok(sample.length<5000)
    assert.equal(state(home,'alpha').proxy.localUpstream,true)
    assert.equal(state(home,'alpha').latestWireTokens,state(home,'alpha').proxy.wireTokens)
    assert.equal(ctx('stats').usage.cached_input_tokens,chat?4000:14500)
    assert.equal(ctx('stats').usage.output_tokens,chat?100:701)
    const frozen=ctx('freeze',{freeze:true})
    assert.equal(frozen.frozen,true)
    const next=[...items,...tools(chat,'new')]
    const untouched=await send(next,{chat})
    assert.deepEqual(untouched,[...first,...next.slice(-2)])
    assert.throws(()=>ctx('fold',{summary:'too early'}),/frozen/)
    ctx('freeze',{freeze:false})
    await send(next,{chat})
    const pair=ctx('map').groups[1]
    ctx('replace',{source:'manual',changes:[{start_id:pair.id,text:'stable'}]})
    ctx('freeze',{freeze:true})
    const projected=await send(next,{chat})
    assert.match(projected[1].content,/stable/)
    assert.equal(projected[2].content,'next')
    assert.equal(ctx('stats').archivedOutputs,2)
    proxy.close()
    await once(proxy,'close')
    assert.equal(ctx('stats').mode,'append-only-hook')
    const again=await fixture(t,{home})
    assert.deepEqual(await again.send(next,{chat}),projected)
    assert.equal(state(home,'alpha').usage.input_tokens,15102)
  })
}

test('parallel calls are indivisible, missing, duplicate and orphan results fail before forwarding',async t=>{
  const {send,requests,ctx}=await fixture(t)
  for (const chat of [false,true]) {
    const [a,ar]=tools(chat,'a','ok'),[b,br]=tools(chat,'b','ok')
    const pair=chat?[{role:'assistant',tool_calls:[...a.tool_calls,...b.tool_calls]},br,ar]:[a,b,br,ar]
    await send([prompt('user'),...pair],{chat})
    assert.equal(ctx('map').groups.length,2)
    for (const items of [[a],[ar],[a,br],[a,ar,a,ar],pair.slice(0,-1)]) await send(items,{chat,status:400})
  }
  assert.equal(requests.length,2)
  assert.throws(()=>wireGroups([{type:'function_call'}],'input','off'))
})
test('auto locks through the last protected item across turns and nested blocks',()=>{
  for (const marker of [
    {encrypted_content:'x'},{signature:'x'},{reasoning_signature:'x'},{redacted_thinking:'x'},
    {type:'redacted_thinking'},{type:'reasoning',encrypted_content:'x'},{type:'reasoning',signature:'x'},
    {source:{replayState:{blocks:[{signature:'x'}]}}},
    {source:{replayState:{blocks:[{type:'redacted_thinking'}]}}},
    {content:[{type:'text'},{content:[{reasoning_signature:'x'}]}]},
    {content:[{type:'redacted_thinking'}]}
  ]) {
    const items=[prompt('past'),{signature:'first'},answer('middle'),marker,answer('safe'),
      prompt('active'),answer('safe too')]
    assert.deepEqual(wireGroups(items,'input').map(g=>g.locked),[true,true,true,true,false,true,false])
    assert.deepEqual(wireGroups(items,'input','off').map(g=>g.locked),[false,false,false,false,false,true,false])
    assert.ok(wireGroups(items,'input','on').every(g=>g.locked))
  }
  assert.equal(wireGroups([{type:'reasoning',summary:[]}],'input')[0].locked,false)
  const [a,ar]=tools(false,'a'),[b,br]=tools(false,'b')
  const groups=wireGroups([a,b,{...br,signature:'x'},ar,answer('after')],'input')
  assert.deepEqual(groups.map(g=>g.locked),[true,false])
})
for (const chat of [false,true]) {
  test((chat?'Chat':'Responses')+' rechecks old edits and previews when reasoning protects the prefix',async t=>{
    const {send,ctx,home}=await fixture(t)
    const past=[{role:'developer',content:'binding'},prompt('old'),answer('work'),...tools(chat,'past')]
    const initial=[...past,prompt('current')]
    const first=await send(initial,{chat})
    assert.match(first[4].output ?? first[4].content,/shadow:ingress/)
    ctx('replace',{source:'manual',start_id:ctx('map').groups[2].id,text:'old summary'})
    assert.match((await send(initial,{chat}))[2].content,/old summary/)
    const marker=chat?answer([{type:'thinking',signature:'protected'}]):{type:'reasoning',encrypted_content:'protected'}
    const prefix=[...initial,marker]
    assert.deepEqual(await send(prefix,{chat}),prefix)
    assert.equal(state(home,'alpha').proxy.snapshot,undefined)
    const steps=state(home,'alpha').steps
    const items=[...prefix,...tools(chat,'safe'),answer('after')]
    const wire=await send(items,{chat})
    assert.deepEqual(wire.slice(0,prefix.length),prefix)
    assert.match(wire.at(-2).output ?? wire.at(-2).content,/shadow:ingress/)
    assert.equal(state(home,'alpha').steps,steps+1)
    const groups=ctx('map').groups
    assert.deepEqual(groups.map(g=>g.locked),[true,true,true,true,true,true,false,false])
    for (const g of groups.slice(0,6)) assert.throws(()=>ctx('replace',{start_id:g.id,text:null}),/Protected/)
    assert.throws(()=>ctx('replace',{start_id:groups[5].id+'..'+groups[6].id,text:null}),/Protected/)
    const receipt=ctx('fold',{source:'manual',start_id:groups[6].id+' .. '+groups[7].id,text:'safe span'})
    assert.deepEqual(receipt.changes[0].sources,groups.slice(6).map(g=>g.id))
    const edited=await send(items,{chat})
    assert.deepEqual(edited.slice(0,prefix.length),prefix)
    assert.match(edited[prefix.length].content,/safe span/)
    const next=[...items,marker,prompt('next'),answer('editable')]
    assert.deepEqual(await send(next,{chat}),next)
    assert.deepEqual(ctx('map').groups.map(g=>g.locked),[true,true,true,true,true,true,true,true,true,true,false])
    assert.equal(ctx('stats').strikes,0)
  })
}
test('newly protected proxy can offload the safe suffix at the exact braking line',async t=>{
  const {send,home}=await fixture(t)
  state(home,'alpha',s=>{s.latest=882000;s.window=950000})
  const items=[prompt('now'),{type:'redacted_thinking'},...tools(false,'new','x'.repeat(8000))]
  const wire=await send(items)
  assert.deepEqual(wire.slice(0,3),items.slice(0,3))
  assert.match(wire[3].output,/shadow:ingress/)
  assert.equal(state(home,'alpha').proxy.protectedPrefix,true)
})
test('range shorthand is unambiguous, disjoint, ordered and atomic',async t=>{
  const {send,ctx}=await fixture(t)
  const items=[answer('a'),answer('b'),answer('c'),prompt('current')]
  await send(items)
  const [a,b,c,d]=ctx('map').groups.map(g=>g.id)
  for (const [args,err] of [
    [{start_id:'unknown'},/Unknown start_id/],[{start_id:a,end_id:'unknown'},/Unknown end_id/],
    [{start_id:b+'..'+a},/Reversed/],[{start_id:a+'..'+b,end_id:c},/never both/],
    [{start_id:a+'..'},/Invalid start_id/],[{start_id:a+'...'+b},/Invalid start_id/],
    [{start_id:a+'..'+b+'..'+c},/Invalid start_id/],[{start_id:a,end_id:b+'..'+c},/one ID/],
    [{start_id:a+'..'+d},/Protected/],[{end_id:b},/Provide start_id/]
  ]) assert.throws(()=>ctx('replace',{...args,text:'bad'}),err)
  assert.throws(()=>ctx('replace',{changes:[{start_id:a+'..'+b,text:'first'},{start_id:b+'..'+c,text:null}]}),/Overlapping/)
  assert.equal(ctx('stats').replacements,0)
  assert.deepEqual(await send(items),items)
  const result=ctx('replace',{source:'manual',changes:[{start_id:a+' .. '+b,text:'merged'},{start_id:c,text:null}]})
  assert.deepEqual(result.changes.map(r=>r.sources),[[a,b],[c]])
  assert.equal((await send(items)).length,2)
})
test('guard on forbids new edits and offload, off unlocks signed spans, never active prompt',async t=>{
  const items=[prompt('new'),{type:'reasoning',encrypted_content:'signed'},...tools(false,'x')]
  for (const guard of ['on','off']) {
    const {send,ctx}=await fixture(t,{guard})
    const out=await send(items)
    if (guard==='on') {
      assert.deepEqual(out,items)
      assert.throws(()=>ctx('replace',{summary:'x'}),/guard/)
    } else {
      assert.match(out[3].output,/shadow:ingress/)
      const groups=ctx('map').groups
      assert.throws(()=>ctx('replace',{start_id:groups[0].id,text:null}),/Protected/)
      ctx('replace',{source:'manual',start_id:groups[1].id,end_id:groups[2].id,text:'work'})
      assert.equal((await send(items)).length,2)
    }
  }
})
test('rejects OAuth hosts, redirects, browser traffic, ambiguous identity and stateful input',async t=>{
  for (const host of ['chatgpt.com','a.chatgpt.com','CHATGPT.COM.','chat.openai.com'])
    assert.throws(()=>upstreamURL('https://'+host+'/api'),/OAuth.*Layer 1/)
  assert.throws(()=>upstreamURL('http://example.org'))
  const {send,requests}=await fixture(t)
  await send([],{status:403,headers:{origin:'https://example.org'}})
  await send([],{status:400,headers:{'x-live-compact-session':'beta'}})
  await send([],{status:400,id:''})
  await send([],{status:400,extra:{previous_response_id:'prior'}})
  assert.equal(requests.length,0)
  await send([],{status:502,extra:{model:'redirect'}})
  assert.equal(requests.length,1)
})
test('notice ranges round-trip in map order across long runs, protected gaps and singletons',t=>{
  const home=temp(t),id='ranges'
  const run=Array.from({length:30},(_,i)=>answer(i+'x'.repeat(2400)))
  const items=[prompt('old'),...run,{role:'developer',content:'keep'},answer('only'),
    prompt('later'),answer('first'),answer('second'),prompt('current')]
  state(home,id,s=>{s.latest=31700})
  const out=project(home,id,'input',items,{instance:'test',window:32000})
  const groups=context(home,id,{action:'map'}).groups
  const ids=groups.map(g=>g.id)
  const notice=out.at(-1).content
  const eligible=notice.match(/Eligible groups: (.+)<\/live_compact_notice>/)?.[1]
  assert.equal(eligible,ids[1]+'..'+ids[30]+', '+ids[32]+', '+ids[34]+'..'+ids[35])
  const changes=eligible.split(', ').map(start_id=>({start_id,text:null}))
  const result=context(home,id,{action:'replace',changes})
  assert.deepEqual(result.changes.map(c=>c.sources),[ids.slice(1,31),[ids[32]],ids.slice(34,36)])
})

test('interleaved summaries and work form one run even when policy lists summaries first',t=>{
  const home=temp(t),id='mixed'
  const items=Array.from({length:5},(_,i)=>answer(i+'x'.repeat(4500)))
  items.push(prompt('current'))
  const send=()=>project(home,id,'input',items,{instance:'test',window:32000})
  send()
  const ids=context(home,id,{action:'map'}).groups.map(g=>g.id)
  context(home,id,{action:'replace',source:'manual',changes:[1,3].map(i=>({start_id:ids[i],text:'summary'.repeat(3500)}))})
  state(home,id,s=>{s.latest=31700;s.latestWireTokens=s.proxy.editedWireTokens})
  const notice=send().at(-1).content
  assert.match(notice,/piggyback fold 2 summaries/)
  assert.equal(notice.split('Eligible groups: ')[1],ids[0]+'..'+ids[4]+'</live_compact_notice>')
})

test('fragmented notices stop at the change limit without cutting an ID or bridging a gap',t=>{
  const home=temp(t),id='fragmented'
  const items=Array.from({length:65},(_,i)=>[answer(i+'x'.repeat(1200)),prompt('gap')]).flat()
  state(home,id,s=>{s.latest=31700})
  const notice=project(home,id,'input',items,{instance:'test',window:32000}).at(-1).content
  const ids=context(home,id,{action:'map'}).groups.filter(g=>g.kind==='work').map(g=>g.id)
  assert.match(notice,/first 8 runs/)
  assert.equal(notice.split('Eligible groups: ')[1],ids.slice(0,8).join(', ')+'</live_compact_notice>')
})

test('notices exist only on the wire and stop after two ignored opportunities',async t=>{
  // The measured history must stay above the economic floor for both notices to remain valid.
  const {send,ctx,home}=await fixture(t,{reportedUsage:{...usage,input_tokens:22500}})
  const items=[prompt('first'),answer(large),prompt('second')]
  // This loopback fixture simulates a metered API above the economic floor.
  state(home,'alpha',s=>{s.billingMode='metered';s.window=64000})
  // At the Astra cache rate this fixture reaches the rent threshold every seven requests.
  const notices=[]
  for (let i=0;i<21;i++) {
    items.push(answer('work '+i))
    const out=await send(items)
    if (out.at(-1).content.includes('<live_compact_notice>')) notices.push(i+1)
  }
  assert.deepEqual(notices,[7,14])
  assert.equal(ctx('stats').strikes,2)
  assert.doesNotMatch(JSON.stringify(items),/live_compact_notice/)
  const prior=ctx('map').groups[1]
  const changes=[{start_id:prior.id,text:'ok'},{start_id:prior.id,text:null}]
  assert.throws(()=>ctx('replace',{changes}),/Overlapping/)
  assert.equal(ctx('stats').replacements,0)
  const input=JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'live_compact_context',
    _meta:{threadId:'alpha'},arguments:{action:'replace',source:'manual',changes:[changes[0]]}}})+'\n'
  const result=spawnSync(process.execPath,['src/mcp-server.js',home],{input,encoding:'utf8'})
  assert.equal(JSON.parse(JSON.parse(result.stdout).result.content[0].text).appliedToHistory,true)
  assert.match((await send(items))[1].content,/ok/)
  assert.equal(result.status,0)
})

test('shortened history protects the new current prompt, expired ingress is restored once',async t=>{
  const {home,send,ctx}=await fixture(t)
  const old=[prompt('first'),answer('response')]
  await send([...old,prompt('second')])
  ctx('replace',{source:'manual',summary:'earlier'})
  assert.deepEqual(await send(old),old)
  const input=[prompt('work'),...tools(false,'test')]
  const wire=await send(input)
  const key=wire[2].output.match(/ingress:[a-f0-9]{32}/)[0]
  const v=vault(home,'alpha')
  for (const ext of ['txt','json']) fs.unlinkSync(join(v.dir,key.replace(':','-')+'.'+ext))
  assert.deepEqual(await send(input),wire)
  assert.equal(v.get(key).body.toString(),large)
  assert.equal(ctx('stats').archivedOutputs,1)
})
test('CLI prints a separate provider without editing configuration and exits cleanly',async t=>{
  const home=temp(t)
  const config=join(home,'config.toml')
  fs.writeFileSync(config,'model_provider = "existing"\n')
  const child=spawn(process.execPath,['bin/codex-live-compact.js','proxy','--port','0','--print-config',
    '--codex-home',home,'--upstream','https://api.openai.com/v1'],{stdio:['ignore','pipe','pipe']})
  t.after(()=>{if (child.exitCode===null && !child.signalCode) child.kill()})
  let text=''
  for await (const chunk of child.stdout) {
    text+=chunk
    if (text.includes('supports_websockets = false')) break
  }
  assert.match(text,/\[model_providers\.live_compact_api\]\n/)
  assert.ok(text.includes('http://'+loopback+':'))
  assert.match(text,/requires_openai_auth = false/)
  assert.equal(fs.readFileSync(config,'utf8'),'model_provider = "existing"\n')
  const exited=once(child,'exit')
  child.kill('SIGTERM')
  const [code]=await exited
  if (process.platform!=='win32') assert.equal(code,0)
})

test('disable bypasses committed folds and previews, preserving archives and separate sessions',async t=>{
  const {send,ctx,home}=await fixture(t)
  const items=[answer('past'),prompt('now'),...tools(false,'call')]
  const projected=await send(items)
  const target=projected[3].output.match(/ingress:[a-f0-9]{32}/)[0]
  ctx('replace',{source:'manual',start_id:ctx('map').groups[0].id,text:'folded'})
  const folded=await send(items)
  const snapshot=state(home,'alpha').proxy.snapshot
  assert.match(folded[0].content,/folded/)
  ctx('disable')
  assert.equal(vault(home,'alpha').has(snapshot),false)
  const disabled=state(home,'alpha')
  assert.deepEqual(await send(items),items)
  assert.deepEqual(state(home,'alpha'),disabled)
  assert.equal(ctx('stats').mode,'disabled')
  assert.deepEqual(ctx('map').groups,[])
  assert.throws(()=>ctx('replace',{text:'skip'}),/disabled/)
  assert.match(ctx('read',{target}).lines[0].text,/evidence/)
  assert.match((await send(items,{id:'beta'}))[3].output,/shadow:ingress/)
  ctx('enable')
  assert.deepEqual(await send(items),folded)
  assert.equal(ctx('stats').archivedOutputs,1)
})

test('successful shell reads survive the proxy without a second offload',async t=>{
  const {send,ctx}=await fixture(t)
  const shell=(id,cmd,output)=>[
    {type:'function_call',name:'exec_command',call_id:id,arguments:JSON.stringify({cmd})},
    {type:'function_call_output',call_id:id,output}
  ]
  const body='evidence\n'.repeat(1050)
  const output='Process exited with code 0\nOutput:\n'+body
  const kept=[prompt('inspect'),...shell('a','cat data.json',output),
    ...shell('b','nl -ba src/a.js',{exit_code:0,stdout:body}),
    ...shell('c','cat missing',{exit_code:1,stderr:body})]
  const wire=await send([...kept,...shell('d','npm test',output)])
  assert.deepEqual(wire.slice(0,kept.length),kept)
  assert.match(wire.at(-1).output,/shadow:ingress/)
  assert.equal(ctx('stats').archivedOutputs,1)
  const huge=[...kept,...shell('e','cat large.json',output.repeat(3))]
  const first=await send(huge)
  assert.match(first.at(-1).output,/shadow:ingress/)
  assert.deepEqual(await send(huge),first)
})

for (const chat of [false,true]) {
  test((chat?'messages':'input')+' archives object outputs verbatim even across rounded-number collisions',async t=>{
    const {home,proxy,requests,ctx}=await fixture(t)
    const field=chat?'messages':'input', key=chat?'content':'output'
    const url='http://'+loopback+':'+proxy.address().port+'/v1/'+(chat?'chat/completions':'responses')
    const items=[prompt('🙂'),...tools(chat,'other','small'),...tools(chat,'object','placeholder')]
    const source=JSON.stringify({[field]:items})
    const escaped='"\\u00'+key.charCodeAt(0).toString(16)+key.slice(1)+'"'
    const first='{ "numbers": [9007199254740993, 1e400, -0], "dup":1,"dup":2,\n "data":"'+large+'" }'
    for (const value of [first,first,first.replace('9007199254740993','9007199254740992')]) {
      const body=source.replace('"placeholder"','null,'+escaped+' : '+value)
      const response=await fetch(url,{method:'POST',headers:{session_id:'alpha'},body})
      assert.equal(response.status,200,await response.text())
      const sample=requests.at(-1).body[field][4][key]
      const target=sample.match(/ingress:[a-f0-9]{32}/)[0]
      const archived=vault(home,'alpha').get(target)
      assert.ok(archived.body.equals(Buffer.from(value)),'archived output must match the last raw field')
      assert.ok(sample.includes(value.split('\n')[0]))
      assert.ok(requests.at(-1).text===body.replace(value,()=>JSON.stringify(sample)))
    }
    assert.equal(ctx('stats').archivedOutputs,2)
  })
  test((chat?'messages':'input')+' substitutes just the changed span and preserves mixed blocks and precise metadata',async t=>{
    const {proxy,requests,ctx}=await fixture(t)
    const path=chat?'chat/completions':'responses'
    const field=chat?'messages':'input'
    const key=chat?'content':'output'
    const blocks=[{type:'input_text',text:large},{type:'input_file',file_id:'file-123'},
      {type:'input_image',image_url:'data:image/png;base64,AA=='},{type:'input_text',text:'end'}]
    const items=[prompt('keep'),...tools(chat,'mixed',blocks),...tools(chat,'plain','change-only-this')]
    const detail='"enum":[9007199254740993, 0.123456789012345678901,1e400,-0], "same":2,"same":4'
    const array=JSON.stringify(items,null,1).replace('"change-only-this"',JSON.stringify(large)+','+detail)
    const source=' { "tools" : [ {'+detail+'} ], "'+field+'":[],"meta":{"'+field+'":false},\n "'+
      field.slice(0,-1)+'\\u'+field.charCodeAt(field.length-1).toString(16).padStart(4,'0')+'" : '+
      array+', "trailing": {'+detail+'} }\n'
    const url='http://'+loopback+':'+proxy.address().port+'/v1/'+path
    for (let attempt=0;attempt<2;attempt++) {
      const res=await fetch(url,{method:'POST',headers:{session_id:'alpha'},body:source})
      assert.equal(res.status,200,await res.text())
      const {body,text}=requests.at(-1)
      assert.deepEqual(body[field][2][key],blocks)
      const sample=body[field][4][key]
      assert.match(sample,/shadow:ingress/)
      const expected=source.replace(JSON.stringify(large)+','+detail,()=>JSON.stringify(sample)+','+detail)
      assert.ok(text===expected,'all bytes outside the edited output must be identical')
      assert.equal(ctx('stats').archivedOutputs,1)
    }
  })
}
test('policy checks the combined deletion across ranges before archiving, manual ranges stay independent',t=>{
  const home=temp(t),id='combined'
  const items=[answer(large+'A'),answer(large+'B'),answer(large+'C'),prompt('current')]
  state(home,id,s=>{s.latest=31700})
  const send=()=>project(home,id,'input',items,{instance:'test',window:32000})
  send()
  const before=state(home,id).proxy
  const [a,b,c]=before.nodes.map(g=>g.id)
  assert.deepEqual(before.authorization.authorizedWorkIds,[a,b,c])
  const changes=[a,c].map(start_id=>({start_id,text:null}))
  const replace=source=>context(home,id,{action:'replace',source,changes})
  assert.throws(()=>replace('policy'),{message:/Policy boundary/,appliedToHistory:false})
  const input=JSON.stringify({id:1,method:'tools/call',params:{name:'live_compact_context',
    _meta:{threadId:id},arguments:{action:'replace',source:'policy',changes}}})+'\n'
  const mcp=spawnSync(process.execPath,['src/mcp-server.js',home],{input,encoding:'utf8'})
  assert.equal(mcp.status,0,mcp.stderr)
  const {result}=JSON.parse(mcp.stdout)
  assert.equal(result.isError,true)
  assert.equal(result.structuredContent.appliedToHistory,false)
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
  const after=state(home,id)
  assert.deepEqual(after.proxy,before)
  assert.equal(after.edits,undefined)
  assert.equal(context(home,id,{action:'stats'}).replacements,0)
  assert.deepEqual(vault(home,id).list(),[])
  assert.deepEqual(send(),items)
  assert.equal(replace('manual').appliedToHistory,true)
  assert.deepEqual(send().slice(0,2),[items[1],items[3]])
  assert.deepEqual(context(home,id,{action:'map'}).groups.map(g=>g.id),[b,before.nodes[3].id])
})
test('policy notices reject unauthorized active work on retries, manual edits keep hard locks',t=>{
  const home=temp(t),id='boundary'
  const items=[prompt('old'),answer(large),prompt('current'),answer('active tail')]
  state(home,id,s=>{s.latest=31700})
  const run=()=>project(home,id,'input',items,{instance:'test',window:32000})
  const out=run()
  const ctx=(action,args)=>context(home,id,{action,...args})
  const [,done,promptGroup,tail]=ctx('map').groups
  const notice=out.at(-1).content
  assert.ok(notice.includes('Eligible groups: '+done.id))
  assert.ok(!notice.includes(tail.id))
  const edit={start_id:tail.id,text:null}
  for (const source of ['policy',undefined]) {
    assert.throws(()=>ctx('replace',{source,...edit}),/Policy boundary/)
    assert.equal(ctx('stats').replacements,0)
    run()
  }
  assert.throws(()=>ctx('replace',{source:'manual',start_id:promptGroup.id,text:null}),/Protected/)
  assert.equal(ctx('replace',{source:'manual',...edit}).appliedToHistory,true)
  assert.throws(()=>ctx('replace',{source:'policy',start_id:done.id,text:'stale'}),/Policy boundary/)
})
