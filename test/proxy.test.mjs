import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import fs from 'node:fs'
import {join} from 'node:path'
import {spawn,spawnSync} from 'node:child_process'
import {temp} from '../scripts/helpers.js'
import {startProxy,loopback,upstreamURL} from '../src/proxy.js'
import {wireGroups} from '../src/projection.js'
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
async function fixture(t,{guard='auto',home=temp(t)}={}) {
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
    const result={usage,model:body.model}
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
    const commit=ctx('replace',{changes:[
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
    ctx('replace',{changes:[{start_id:a.id,text:'extra constraint',correction:true}]})
    const corrected=await send(items,{chat})
    assert.match(corrected[0].content,/first summary[\s\S]*Factual correction: extra constraint/)
    const [a2,b2]=ctx('map').groups
    const merged=ctx('fold',{changes:[{start_id:a2.id,text:null},{start_id:b2.id,text:'combined'}]})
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
    ctx('replace',{changes:[{start_id:pair.id,text:'stable'}]})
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
test('auto protects active signed reasoning and its outputs, still allows earlier clean ranges',async t=>{
  const {send,ctx}=await fixture(t)
  const active=[prompt('new'),{type:'reasoning',encrypted_content:'signed',summary:[]},...tools(false,'secret')]
  const items=[{role:'developer',content:'binding'},prompt('old'),answer(large),...active]
  assert.deepEqual(await send(items),items)
  const groups=ctx('map').groups
  assert.deepEqual(groups.map(g=>g.locked),[true,false,false,true,true,true])
  for (const i of [0,3,4,5]) assert.throws(()=>ctx('replace',{start_id:groups[i].id,text:null}),/Protected/)
  assert.equal(ctx('stats').replacements,0)
  ctx('replace',{start_id:groups[1].id,end_id:groups[2].id,text:'done'})
  const out=await send(items)
  assert.deepEqual(out.slice(-active.length),active)
  assert.equal(out[0].role,'developer')
  assert.equal(ctx('stats').strikes,0)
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
      ctx('replace',{start_id:groups[1].id,end_id:groups[2].id,text:'work'})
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
test('notices exist only on the wire and stop after two ignored opportunities',async t=>{
  const {send,ctx,home}=await fixture(t)
  const items=[prompt('first'),answer(large),prompt('second')]
  let notices=0
  for (let i=0;i<12;i++) {
    items.push(answer('work '+i))
    const out=await send(items)
    if (out.at(-1).content.includes('<live_compact_notice>')) notices++
  }
  assert.equal(notices,2)
  assert.equal(ctx('stats').strikes,2)
  assert.doesNotMatch(JSON.stringify(items),/live_compact_notice/)
  const prior=ctx('map').groups[1]
  const changes=[{start_id:prior.id,text:'ok'},{start_id:prior.id,text:null}]
  assert.throws(()=>ctx('replace',{changes}),/Overlapping/)
  assert.equal(ctx('stats').replacements,0)
  const input=JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'live_compact_context',
    _meta:{threadId:'alpha'},arguments:{action:'replace',changes:[changes[0]]}}})+'\n'
  const result=spawnSync(process.execPath,['src/mcp-server.js',home],{input,encoding:'utf8'})
  assert.equal(JSON.parse(JSON.parse(result.stdout).result.content[0].text).appliedToHistory,true)
  assert.match((await send(items))[1].content,/ok/)
  assert.equal(result.status,0)
})

test('shortened history protects the new current prompt, expired ingress is restored once',async t=>{
  const {home,send,ctx}=await fixture(t)
  const old=[prompt('first'),answer('response')]
  await send([...old,prompt('second')])
  ctx('replace',{summary:'earlier'})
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
