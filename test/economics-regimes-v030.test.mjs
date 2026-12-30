import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { EventEmitter, once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { Readable, PassThrough } from 'node:stream'
import { temp } from '../scripts/helpers.js'
import { parseHostConfig, readHostConfig, parseUsableWindow } from '../src/config.js'
import { handle } from '../src/index.js'
import { manage } from '../src/manager.js'
import { context, snapshotChangeInputs } from '../src/context.js'
import { state, vault } from '../src/shadow.js'
import { readTelemetry, recordUsage, hookUsage } from '../src/telemetry.js'
import { decide, effectiveLatest, ingressPolicy, policy, usableWindow, userTurn } from '../src/session-policy.js'
import { createProxy, usageObserver } from '../src/proxy.js'
import { disconnect, project, wireGroups } from '../src/projection.js'
import { isLocalEndpointUrl, isLocalProviderId, isZeroCostCard, resolveBillingRegime, resolvePriceRates,
  LOCAL_COMPUTE_RATES, UNLISTED_CLOUD_RATES, PolicyController, SessionEstimators, POST_FOLD_GAP,
  economicOccupancyFloor, minEconomicRelief, computeFixedCompactionCost, computeReworkCost,
  computeBashIngressThreshold } from '../src/penro-policy.js'

function env(t,key) {
  const previous = process.env[key]
  t.after(()=>{ if (previous===undefined) delete process.env[key]; else process.env[key] = previous })
  return value=>{ process.env[key]=value }
}
const user = {id:'prompt',kind:'user',tokens:10,complete:true}
const work = (tokens,id='done')=>({id,kind:'work',tokens,complete:true})
const answer = content=>({role:'assistant',content})
const prompt = content=>({role:'user',content})
const zero = {input:0,cacheRead:0,output:0}
const metered = {rates:[1,0.1,5],usableWindow:100000}
const rentTotals = p=>[p.rentDone,p.rentActive,p.rentSummary,p.rentMixed]
const reload = s=>JSON.parse(JSON.stringify(s))

test('Total uses 90% of raw context even with an explicit limit or only usable telemetry',t=>{
  const cap=env(t,'CODEX_LIVE_COMPACT_USABLE_WINDOW')
  cap('')
  for (const [raw,window,autoCompactLimit,expected] of [
    [272000,258400,245000,244800],[272000,258400,undefined,244800],
    [275000,261250,undefined,247500],[275000,261250,245000,245000],
    [272000,258400,258400,244800],[1000000,258400,943718,244800]
  ]) {
    for (const configWindow of [raw,undefined])
      assert.equal(usableWindow({window,configWindow,autoCompactLimit}),expected)
  }
  const s={configWindow:1000000,window:258400,autoCompactLimit:943718,latest:244799}
  assert.equal(decide(s,[work(200000),user]).urgent,true)
  assert.equal(usableWindow({window:261250,configWindow:128000,autoCompactLimit:400000}),115200)
  assert.equal(usableWindow({window:200000,configWindow:275000}),189473)
  assert.equal(usableWindow({configWindow:275000}),247500)
  assert.equal(usableWindow({}),115200)
  assert.equal(usableWindow({window:100000,userUsableWindow:1}),4096)
  cap('200k')
  assert.equal(usableWindow(s),200000)
  assert.equal(usableWindow({...s,autoCompactLimit:3000}),3000)
  cap('1m')
  assert.equal(usableWindow(s),244800)
  for (const [raw,expected] of [['200k',200000],['0.5m',500000],['300001',300001],['2M',2000000]]) {
    cap(raw)
    assert.equal(parseUsableWindow(raw),expected)
    assert.equal(usableWindow({window:1000000,autoCompactLimit:600000}),Math.min(expected,600000))
  }
  for (const invalid of ['','0','+1','2.1','10mb','Infinity','5e5','-2k']) {
    cap(invalid)
    assert.equal(usableWindow({window:261250}),247500)
  }
})

test('decimal window caps shift digits exactly and brake at the resulting limit',t=>{
  env(t,'CODEX_LIVE_COMPACT_USABLE_WINDOW')('128.01k')
  const s={window:258400,latest:128009}
  assert.equal(parseUsableWindow('128.01k'),128010)
  assert.equal(usableWindow(s),128010)
  assert.equal(decide(s,[work(100000),user]).urgent,true)
  for (const [raw,n] of [['0.5m',500000],['0.000001M',1],['1.002K',1002],['9007199254740.991k',Number.MAX_SAFE_INTEGER]])
    assert.equal(parseUsableWindow(raw),n)
  for (const raw of ['1.0000k','0.1000000M','1.0','0.000k','9007199254740.992k'])
    assert.equal(parseUsableWindow(raw),undefined)
})

test('dotted TOML keys select trusted limits and loopback providers without widening project permissions',t=>{
  const home=temp(t), cwd=join(home,'repo v1.2 = demo'), path=join(home,'config.toml')
  fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
  fs.writeFileSync(join(cwd,'.codex','config.toml'),[
    'model_auto_compact_token_limit=65_000','profiles.work.model_auto_compact_token_limit=70000',
    'model_providers.custom.base_url="https://example.org"'
  ].join('\n'))
  const project=JSON.stringify(cwd), url='http://127.0.0.1:8000/v1'
  for (const trust of ['projects.'+project+'.trust_level = "trusted"',
    '[projects]\n'+project+' . "trust_level" = \'trusted\' # home']) {
    fs.writeFileSync(path,['model_context_window=275000','profile="work"','profiles.work.model_provider="custom"',
      'model_providers.custom.base_url="'+url+'"',trust].join('\n'))
    const s={latest:64999,model:'gpt-5.4'}
    hookUsage(home,{cwd},s)
    assert.equal(usableWindow(s),65000)
    assert.equal(decide(s,[work(50000),user]).urgent,true)
    assert.equal(s.policy.cfg.regime,'local')
    assert.equal(readHostConfig(home,cwd).baseUrl,url)
  }
  fs.writeFileSync(path,'model_context_window=275000\nprojects.'+project+'.trust_level="untrusted"')
  assert.equal(readHostConfig(home,cwd).autoCompactLimit,undefined)
  assert.equal(parseHostConfig('model_provider="a.b"\n[model_providers]\n"a.b".base_url="'+url+'"').baseUrl,url)
  assert.equal(parseHostConfig('model_provider="a.b"\nmodel_providers.a.b.base_url="'+url+'"').baseUrl,undefined)
})

test('bounded TOML scan merges just the selected profile and provider without persisting URLs',t=>{
  const home=temp(t), path=join(home,'config.toml')
  const text=[
    'model_context_window = 272_000','model_auto_compact_token_limit = 250000',
    'model_provider = "openai"','profile = "work" # active',
    'instructions = """','[profiles.work]','model_context_window = 1','"""',
    '[profiles."work"]','model_context_window = 275_000','model_provider = \'custom\'',
    '[profiles.other]','model_auto_compact_token_limit = 5000',
    '[model_providers."custom"]','base_url = "http://127.0.0.1:8080/v1#private" # literal hash',
    '[model_providers.openai]','base_url = "https://example.org/v1"'
  ].join('\r\n')
  assert.deepEqual(parseHostConfig(text),{configWindow:275000,autoCompactLimit:250000,provider:'custom',
    baseUrl:'http://127.0.0.1:8080/v1#private'})
  fs.writeFileSync(path,text.replace('[profiles."work"]','[profiles."work"]\nmodel_auto_compact_token_limit = 245000'))
  const s={}
  hookUsage(home,{hook_event_name:'PreToolUse'},s)
  assert.equal(usableWindow(s),245000)
  assert.equal(policy(s).cfg.regime,'local')
  assert.ok(!JSON.stringify(s).includes('private'))
  fs.writeFileSync(path,'model_provider="ollama"\nmodel_context_window=90000')
  hookUsage(home,{},s)
  assert.equal(usableWindow(s),81000)
  assert.equal(policy(s).cfg.regime,'local')
  fs.writeFileSync(path,'model_context_window=55555\n#'+'x'.repeat(1024**2))
  assert.deepEqual(readHostConfig(home),{})
  fs.writeFileSync(path,'model_provider="local"\nnotes="""')
  assert.deepEqual(readHostConfig(home),{})
})

test('trusted projects honor limits but cannot override profile, model_provider, openai_base_url, model_providers or profiles',t=>{
  const home=temp(t), root=join(home,'repo v1.2'), sub=join(root,'sub'), cwd=join(sub,'src')
  const session_id='project', config=join(home,'config.toml')
  const write=(dir,body)=>{
    fs.mkdirSync(join(dir,'.codex'),{recursive:true})
    fs.writeFileSync(join(dir,'.codex','config.toml'),body)
  }
  fs.mkdirSync(cwd,{recursive:true})
  const base=['profile="work"','model_context_window=275000','model_provider="custom"',
    '[profiles.work]','model_auto_compact_token_limit=245_000',
    '[profiles.other]','model_context_window=75000',
    '[model_providers.custom]','base_url="https://example.org"'].join('\n')
  const trust='\n[projects.'+JSON.stringify(root)+']\ntrust_level="trusted" # parent'
  fs.writeFileSync(config,'openai_base_url="http://127.0.0.1:8000/v1"'+trust)
  write(root,'openai_base_url="https://example.org"\nmodel_auto_compact_token_limit=128_000')
  assert.equal(readHostConfig(home,cwd).baseUrl,'http://127.0.0.1:8000/v1')
  fs.writeFileSync(config,base+trust)
  write(root,'profile="other"\nmodel_provider="cloud"\nmodel_auto_compact_token_limit=128_000')
  write(sub,['[model_providers."custom"]','base_url="http://127.0.0.1:8040/v1#private"',
    '[profiles.work]','model_auto_compact_token_limit=245000'].join('\n'))
  assert.equal(readHostConfig(home,root).baseUrl,'https://example.org')
  assert.deepEqual(readHostConfig(home,cwd),{configWindow:275000,autoCompactLimit:128000,
    provider:'custom',baseUrl:'https://example.org'})
  handle(home,{session_id,hook_event_name:'SessionStart',cwd})
  const send=()=>project(home,session_id,'input',[answer('past'),prompt('continue')],{instance:'proxy',model:'gpt-5.4'})
  send()
  const first=state(home,session_id)
  assert.equal(first.policy.cfg.usableWindow,128000)
  assert.equal(first.policy.cfg.regime,'known_cloud')
  assert.ok(!JSON.stringify(first).includes('private'))
  write(sub,'model_auto_compact_token_limit=96000\nmodel_provider="ollama"')
  send()
  assert.equal(state(home,session_id).policy.cfg.usableWindow,96000)
  assert.equal(state(home,session_id).policy.cfg.regime,'known_cloud')
  write(sub,'model_provider="incomplete')
  assert.equal(readHostConfig(home,cwd).autoCompactLimit,128000)
  write(sub,'model_provider="local"\nmodel_auto_compact_token_limit=51000')
  fs.writeFileSync(config,base+trust+'\n[projects.'+JSON.stringify(sub)+']\ntrust_level="untrusted"')
  handle(home,{session_id,cwd,hook_event_name:'PreToolUse'})
  send()
  const denied=state(home,session_id)
  assert.equal(denied.policy.cfg.usableWindow,245000)
  assert.equal(denied.policy.cfg.regime,'known_cloud')
})

test('linked descendants cannot import provider or limit settings from outside a trusted root',t=>{
  const home=temp(t), root=join(home,'trusted'), outside=join(home,'elsewhere')
  fs.mkdirSync(join(root,'.codex'),{recursive:true})
  fs.mkdirSync(join(outside,'.codex'),{recursive:true})
  fs.writeFileSync(join(home,'config.toml'),'[projects.'+JSON.stringify(root)+']\ntrust_level="trusted"')
  fs.writeFileSync(join(root,'.codex','config.toml'),'model_auto_compact_token_limit=128000')
  fs.writeFileSync(join(outside,'.codex','config.toml'),'model_auto_compact_token_limit=94000\nmodel_provider="local"')
  const cwd=join(root,'linked')
  fs.symlinkSync(outside,cwd,process.platform==='win32'?'junction':'dir')
  const config=readHostConfig(home,cwd)
  assert.equal(config.autoCompactLimit,128000)
  assert.equal(config.provider,undefined)
})

test('only home grants project trust and verified rollout cwd works without hook cwd',t=>{
  const home=temp(t), session_id='config', cwd=join(home,'project'), config=join(home,'config.toml')
  const trust="[projects.'"+cwd+"']\ntrust_level='trusted'"
  fs.mkdirSync(join(cwd,'.codex'),{recursive:true})
  fs.writeFileSync(join(cwd,'.codex','config.toml'),'model_auto_compact_token_limit=128000\nmodel_provider="mlx"\n'+trust)
  const base='model_auto_compact_token_limit=245000\n'
  fs.writeFileSync(config,base+'instructions="""\n'+trust+'\n"""')
  assert.equal(readHostConfig(home,cwd).autoCompactLimit,245000)
  fs.writeFileSync(config,base+trust)
  fs.mkdirSync(join(home,'sessions'))
  const transcript_path=join(home,'sessions','rollout-config.jsonl')
  fs.writeFileSync(transcript_path,JSON.stringify({type:'session_meta',payload:{id:session_id,cwd}})+'\n')
  const s={}
  hookUsage(home,{session_id,transcript_path,model_context_window:258400},s)
  assert.equal(usableWindow(s),128000)
  assert.equal(s.configLocal,undefined)
  assert.equal(policy(s).cfg.regime,'unlisted_cloud')
  hookUsage(home,{cwd:home},s)
  assert.equal(usableWindow(s),244800)
  assert.equal(s.configLocal,undefined)
})

test('the installed hook loads the active quoted profile and honors host updates without a usage sample',t=>{
  const home=temp(t),session_id='installed'
  fs.writeFileSync(join(home,'config.toml'),[
    'profile="local dev"','model_provider="cloud"','[profiles."local dev"]',
    '"model_provider"="mlx"','model_context_window=275000','model_auto_compact_token_limit=245000',
    '[profiles.localdev]','model_context_window=70000'
  ].join('\n'))
  const {cache}=manage(home)
  const invoke=payload=>JSON.parse(execFileSync(process.execPath,[join(cache,'src','index.js'),home],{
    input:JSON.stringify({session_id,...payload}),encoding:'utf8',env:{...process.env,CODEX_HOME:home}
  }))
  assert.deepEqual(invoke({hook_event_name:'PostModelRequest',token_usage:{input_tokens:100}}),{})
  const s=state(home,session_id)
  assert.equal(s.policy.cfg.regime,'local')
  assert.equal(s.policy.cfg.usableWindow,245000)
  assert.deepEqual(invoke({hook_event_name:'SessionStart',model_auto_compact_token_limit:220000}),{})
  assert.deepEqual(invoke({hook_event_name:'PostToolUse',tool_name:'Read',tool_response:'ok',
    model_auto_compact_token_limit:210000}),{})
  const current=state(home,session_id)
  assert.equal(usableWindow(current),210000)
  assert.equal(current.samples,1)
})

test('verified header, turn context, token counts and hook-only limits reach the same session',t=>{
  const home=temp(t),session_id='limits'
  fs.mkdirSync(join(home,'sessions'))
  const transcript_path=join(home,'sessions','rollout-limits.jsonl')
  const append=(type,payload)=>fs.appendFileSync(transcript_path,JSON.stringify({type,payload})+'\n')
  const req={session_id,transcript_path,hook_event_name:'PostModelRequest'}
  append('session_meta',{id:session_id,model_context_window:261250,model_auto_compact_token_limit:245000})
  append('response_item',{text:'a'.repeat(300000)})
  assert.equal(readTelemetry(home,req).autoCompactLimit,245000)
  append('turn_context',{model_auto_compact_token_limit:230000})
  assert.equal(readTelemetry(home,req).autoCompactLimit,230000)
  append('event_msg',{type:'token_count',info:{model_auto_compact_token_limit:220000,last_token_usage:{input_tokens:500}}})
  handle(home,req)
  assert.equal(state(home,session_id).policy.cfg.usableWindow,220000)
  state(home,session_id,s=>{s.proxy={pid:process.pid,nodes:[]}})
  handle(home,{session_id,hook_event_name:'PreToolUse',model_auto_compact_token_limit:210000,token_usage:{input_tokens:1500}})
  const s=state(home,session_id)
  assert.equal(usableWindow(s),210000)
  assert.equal(s.samples,1)
  assert.equal(s.latest,500)
  hookUsage(home,{token_usage:{model_auto_compact_token_limit:190000}},s)
  assert.equal(usableWindow(s),190000)
})

test('local routing uses provider IDs and address boundaries, with explicit billing taking precedence',t=>{
  const ip=(...parts)=>'http://'+parts.join('.')+':8080/v1'
  const ipv6=(prefix,suffix='1')=>'https://['+prefix+'::'+suffix+']/v1'
  for (const address of [ip(127,1,2,3),ip(10,0,0,1),ip(172,16,0,1),ip(172,31,255,255),ip(192,168,5,5),
    ip(100,64,0,1),ip(100,127,255,255),ip(169,254,5,1),ipv6(''),ipv6('fc00'),ipv6('fdff'),
    ipv6('fe80'),ipv6('febf'),ipv6('','ffff:7f00:1'),'local'+'host:9999','http://device.'+'local.',
    'unix:/var/run/engine','socket:ai']) {
    assert.equal(isLocalEndpointUrl(address),true,address)
    assert.equal(resolveBillingRegime({baseUrl:address,model:'gpt-5.4'}),'local')
    assert.equal(resolveBillingRegime({baseUrl:address,model:'gpt-5.4',billingMode:'metered'}),'known_cloud')
  }
  for (const address of [ip(172,15,0,1),ip(172,32,0,0),ip(100,63,0,1),ip(100,128,0,1),ipv6('fec0'),
    ipv6('2001'),'https://example.org/127.0.0.1','https://local'+'host.example.org','bad url',null])
    assert.equal(isLocalEndpointUrl(address),false,address)
  for (const provider of ['ollama','lmstudio','lm-studio','vllm','llama.cpp','llamacpp','mlx','sglang',
    'localai','jan','koboldcpp','exo','tabby','strata','local']) {
    assert.ok(isLocalProviderId(' '+provider.toUpperCase()+' '))
    assert.equal(resolveBillingRegime({provider}),'local')
    assert.equal(resolveBillingRegime({provider,explicitRates:[1,0.2,2]}),'local')
    assert.equal(resolveBillingRegime({provider,explicitRates:[1,0.2,2],billingMode:'metered'}),'known_cloud')
  }
  assert.equal(isLocalProviderId('janus'),false)
  const setMode=env(t,'CODEX_LIVE_COMPACT_BILLING_MODE')
  for (const [mode,regime] of [['flat','flat'],['local','local'],['metered','unlisted_cloud'],['auto','local']]) {
    setMode(mode)
    assert.equal(policy({provider:'mlx'}).cfg.regime,regime)
  }
})

test('zero cost and zero cache prices are distinct, including standalone cost helpers',()=>{
  assert.ok(isZeroCostCard(zero))
  for (const card of [{},{input:0},{...zero,cacheWrite:0.1},{...zero,input:2}])
    assert.equal(isZeroCostCard(card),false)
  assert.ok(Object.isFrozen(LOCAL_COMPUTE_RATES) && Object.isFrozen(UNLISTED_CLOUD_RATES))
  assert.equal(resolvePriceRates('gpt-5.4',undefined,zero),LOCAL_COMPUTE_RATES)
  assert.equal(resolvePriceRates('gpt-5.4',[1,0.2,2],zero),LOCAL_COMPUTE_RATES)
  assert.equal(resolvePriceRates('custom'),UNLISTED_CLOUD_RATES)
  assert.deepEqual(resolvePriceRates('hy4'),[0.417,0.021,1.2505])
  assert.deepEqual(resolvePriceRates('gpt-6.3-astra'),[8,0.4,40])
  assert.deepEqual(resolvePriceRates('custom',undefined,{input:2,cacheRead:0,output:0}),[2,0.1,0])
  assert.deepEqual(resolvePriceRates('gpt-5.4',undefined,{input:2,cacheRead:0,output:7}),[2,0.2,7])
  assert.deepEqual(resolvePriceRates('custom',undefined,{input:2,cacheRead:0.5,output:4}),[2,0.5,4])
  assert.throws(()=>resolvePriceRates('custom',[1,0,5]),/Invalid/)
  for (const fn of [computeFixedCompactionCost,computeReworkCost,computeBashIngressThreshold]) {
    assert.equal(fn([2,0,3],1,1500,10,120),fn([2,0.1,3],1,1500,10,120))
    assert.equal(fn([0,0,0],1,1500,10,120),fn(LOCAL_COMPUTE_RATES,1,1500,10,120))
  }
})

const inventory=[work(35000),...['s1','s2'].map(id=>({...work(12000,id),kind:'summary'})),user,
  ...Array.from({length:30},(_,i)=>work(1800,'a'+i))]
test('local and flat sessions keep ingress, earn no rent in any pool and brake strictly before the host',()=>{
  for (const preset of ['latest','experimental','paper-v1']) {
    for (const source of [{proxy:{localUpstream:true}},{cost:zero},{billingMode:'local'},{billingMode:'flat'}]) {
      let s={preset,window:261250,autoCompactLimit:245000,model:'gpt-6.3-astra',latest:140000,...source}
      for (let step=0;step<40;step++) {
        assert.equal(decide(s,inventory).shouldNotify,false)
        assert.deepEqual(rentTotals(s.policy),[0,0,0,0])
        if (step===20) s=reload(s)
      }
      assert.equal(s.policy.cfg.cliff,undefined)
      assert.equal(s.policy.cfg.rentCost(),0)
      assert.deepEqual(s.policy.cfg.rates,[10,1,25])
      assert.equal(ingressPolicy(s).worth(70000,950,860),true)
      s.latest=usableWindow(s)-s.brakingMargin
      const d=decide(s,inventory,{quiet:true,postCompaction:true})
      assert.equal(d.urgent,true)
      assert.equal(d.maxChanges,8)
      assert.ok(s.latest<usableWindow(s))
    }
  }
})

test('zero callbacks also shut off routine work after a previously accumulated rent surplus',()=>{
  const p=new PolicyController({...metered,usableWindow:300000,rentCost:()=>0})
  p.rentDone=p.rentActive=p.rentMixed=p.rentSummary=1e9
  p.activeSplitUnlocked=true
  for(let i=0;i<12;i++) assert.equal(p.decide(inventory,150000).mode,'none')
  assert.deepEqual(rentTotals(p),[1e9,1e9,1e9,1e9])
  assert.equal(p.decide(inventory,295000).urgent,true)
})

test('unmetered paper hooks hold the checkpoint until the braking margin',t=>{
  const home=temp(t)
  for (const billingMode of ['local','flat']) {
    state(home,billingMode,s=>Object.assign(s,{preset:'paper-v1',billingMode}))
    const report=input_tokens=>handle(home,{session_id:billingMode,hook_event_name:'PostModelRequest',
      model_context_window:261250,model_auto_compact_token_limit:245000,token_usage:{input_tokens}})
    assert.deepEqual(report(232999),{})
    assert.match(report(233000).hookSpecificOutput.additionalContext,/checkpoint/)
  }
})

test('protected ingress counts the pending tool result exactly once at the pressure line',t=>{
  const home=temp(t)
  const items=[prompt('now'),{type:'redacted_thinking'},
    {type:'function_call',call_id:'c',name:'lookup',arguments:'{}'},
    {type:'function_call_output',call_id:'c',output:'x'.repeat(8000)}]
  const measured=wireGroups(items,'input').reduce((n,g)=>n+g.tokens,0)
  for (const gap of [1,0]) {
    const id='gap'+gap
    state(home,id,s=>{
      Object.assign(s,{window:950000,latest:884000-measured+100-gap,latestWireTokens:100})
      for(let i=0;i<20;i++) policy(s).onOffloadOutcome(true)
    })
    const output=project(home,id,'input',items,{instance:'test'})[3].output
    assert.equal(output.includes('shadow:ingress'),gap===0)
  }
})

test('1M turn-three replay at 35,651 tokens never folds unlisted work on rent alone',()=>{
  const s={model:'unlisted',window:1000000,autoCompactLimit:1000000}
  const nodes=[work(35000),user,work(641,'tail')]
  for (const [turn,input_tokens] of [8000,21000,35651].entries()) {
    userTurn(s)
    recordUsage(s,{input_tokens,cached_input_tokens:0})
    const d=decide(s,nodes)
    assert.equal(d.shouldNotify,false)
    assert.equal(s.policy.cfg.regime,'unlisted_cloud')
    assert.equal(s.policy.settings.lambda,turn===2?3:2)
    assert.equal(s.policy.settings.fidelityContract,true)
  }
  for (let i=0;i<100;i++) assert.equal(decide(s,nodes).mode,'none')
  assert.ok(s.policy.rentDone>1000000)
  recordUsage(s,{input_tokens:96000,cached_input_tokens:30000})
  assert.equal(decide(s,nodes).mode,'done')
  assert.equal(s.policy.cfg.lambda,2)
  assert.equal(policy({...s,preset:'paper-v1'}).settings.lambda,1)
  assert.equal(policy({...s,preset:'paper-v1'}).settings.fidelityContract,false)
})

test('the economic floor and net relief gate each routine path, including an unlocked active tail',()=>{
  for (const [window,floor,relief] of [[4096,1843,819],[64000,21120,12000],[245000,35600,12000],
    [400000,48000,16000],[1000000,96000,32000],[4000000,96000,32000]]) {
    assert.equal(economicOccupancyFloor(window),floor)
    assert.equal(minEconomicRelief(window),relief)
  }
  const controller=(opts={})=>new PolicyController({...metered,rentCost:()=>1e7,...opts})
  for (const [kind,nodes] of [
    ['done',[work(15000),user]],
    ['fold',['a','b'].map(id=>({...work(11000,id),kind:'summary'}))],
    ['active',[user,...Array.from({length:40},(_,i)=>work(700,'a'+i))]]
  ]) {
    const p=controller()
    p.activeSplitUnlocked=true
    assert.equal(p.decide(nodes,23999).mode,'none')
    assert.equal(p.decide(nodes,24000).mode,kind)
    const small=nodes.map(n=>({...n,tokens:Math.floor(n.tokens/3)}))
    const d=p.decide(small,30000)
    if (kind==='active') assert.ok(d.activeOlderTokens>0)
    assert.equal(d.mode,'none')
  }
  const tiny=[work(5000),user]
  const paper=controller({preset:'paper-v1'})
  paper.rentDone=1e8
  assert.equal(paper.decide(tiny,10000).mode,'done')
  const cliff=controller({usableWindow:1000000,cliff:50000}).decide(tiny,49000,{postCompaction:true})
  assert.equal(cliff.mode,'cliff')
  assert.equal(cliff.maxChanges,8)
  assert.equal(controller().decide(tiny,99000).urgent,true)
})

test('latest and experimental clamp L3 barriers on every card, preserving paper and L1 rates',()=>{
  const rates=[1,0.5,1], nodes=[work(22000),user]
  assert.equal(computeFixedCompactionCost(rates,1,50000,1000,610),52610)
  assert.equal(computeFixedCompactionCost([1,0.1,5],1,50000,1000,610),105490)
  for (const preset of ['latest','experimental']) for (const explicitPriceRates of [false,true]) {
    const p=new PolicyController({...metered,rates,preset,explicitPriceRates,rentCost:()=>70000})
    assert.equal(p.decide(nodes,50000).mode,'none')
    assert.equal(p.decide(nodes,50000).mode,'done')
    assert.deepEqual(p.cfg.rates,rates)
  }
  const paper=new PolicyController({...metered,rates,preset:'paper-v1',explicitPriceRates:true})
  paper.rentDone=50000
  assert.equal(paper.decide(nodes,50000).mode,'done')
  const s={latest:50000,window:200000,cost:{input:1,cacheRead:0.5,output:1}}
  assert.equal(ingressPolicy(s).threshold,computeBashIngressThreshold(rates,1,50000,10,650))
})

test('quiet steps still accrue rent, committed folds pause eight decisions and leave hard urgency live',()=>{
  const route={model:'gpt-6-luna',window:300000,autoCompactLimit:300000}
  let p=policy({...route})
  p.decide(inventory,150000,{quiet:true})
  assert.ok(rentTotals(p).every(v=>v>0))
  p.onCompacted({kind:'append',pool:'done',removedTokens:35000,summaryTokens:500})
  const initial=rentTotals(p)
  assert.equal(POST_FOLD_GAP,8)
  for (let i=0;i<8;i++) {
    if (i===4) p=policy(reload({...route,policy:p}))
    assert.equal(p.decide(inventory,150000).mode,'none')
    assert.deepEqual(rentTotals(p),initial)
  }
  p.decide(inventory,150000,{quiet:true})
  assert.ok(rentTotals(p).every((v,i)=>v>initial[i]))
  p.onCompacted({kind:'fold',pool:'fold',removedTokens:24000,summaryTokens:4000})
  assert.equal(p.decide(inventory,295000,{quiet:true}).urgent,true)
  assert.equal(p.rentSummary,0)
  assert.equal(p.rentMixed,0)
})

for (const trigger of ['fold','native','fold then native']) test(trigger+' keeps the rent freeze across preset changes',t=>{
  const home=temp(t), id='pause', items=[answer('x'.repeat(600000)),prompt('go0')]
  const send=()=>project(home,id,'input',items,{instance:'one',model:'gpt-5.4',window:950000})
  send()
  if (trigger!=='native') {
    items[1]=prompt('go1')
    send()
    const {proxy}=state(home,id)
    assert.equal(proxy.authorization.mode,'done')
    context(home,id,{action:'fold',source:'policy',start_id:proxy.nodes[0].id,text:'done'})
    items.push(answer('y'.repeat(600000)),prompt('new'))
  }
  if (trigger==='fold then native') send()
  if (trigger!=='fold') handle(home,{session_id:id,hook_event_name:'PostCompact'})
  assert.equal(state(home,id).policy.postFoldRemaining,POST_FOLD_GAP)
  for (let i=0;i<=POST_FOLD_GAP;i++) {
    if (i===0 || i===4) context(home,id,{action:'preset',preset:'experimental'})
    if (i===3) context(home,id,{action:'preset',preset:'latest'})
    items[items.length-1]=prompt('next'+i)
    send()
    const s=state(home,id)
    assert.equal(s.policy.postFoldRemaining,Math.max(0,POST_FOLD_GAP-i-1))
    if (i===POST_FOLD_GAP) assert.ok(s.policy.rentDone>0)
    else {
      assert.deepEqual(rentTotals(s.policy),[0,0,0,0])
      assert.equal(s.proxy.authorization,undefined)
    }
  }
})

test('hard urgency still brakes without new rent throughout the post-fold gap',()=>{
  for (const preset of ['latest','experimental','paper-v1']) {
    const p=new PolicyController({...metered,preset})
    p.onCompacted({kind:'fold',pool:'fold',removedTokens:24000,summaryTokens:4000})
    for (let i=0;i<POST_FOLD_GAP;i++) {
      assert.equal(p.decide(inventory,99999).urgent,true)
      assert.deepEqual(rentTotals(p),[0,0,0,0])
    }
    p.decide(inventory,50000,{quiet:true})
    assert.ok(p.rentSummary>0 && p.rentMixed>0)
  }
})
test('latest keeps cumulative archive misses, compactions and reuse braking across quiet turns',()=>{
  for (const preset of ['latest','vnext','paper-v1','experimental']) {
    const e=new SessionEstimators(preset)
    e.observeCompaction({kind:'append',pool:'done',removedTokens:10000,summaryTokens:500})
    e.observeReuse(20,true)
    const tau=e.getTau()
    for (let i=0;i<8;i++) { e.observeStep(5000,12000); e.onUserTurn() }
    if (preset==='experimental') {
      assert.ok(e.archiveMisses<1 && e.doneCompactions<1 && e.getTau()<tau)
    } else {
      assert.equal(e.archiveMisses,1)
      assert.equal(e.doneCompactions,1)
      assert.equal(e.getTau(),tau)
      assert.equal(e.getDoneMissRate(),1)
    }
  }
})

test('changing from metered to flat clears accrued rent and the cloud cliff',()=>{
  const s={window:500000,model:'gpt-5.4',latest:150000}
  decide(s,inventory)
  assert.ok(rentTotals(s.policy).every(v=>v>0))
  assert.equal(s.policy.cfg.cliff,272000)
  s.billingMode='flat'
  s.latest=269000
  assert.equal(decide(s,inventory).shouldNotify,false)
  assert.deepEqual(rentTotals(s.policy),[0,0,0,0])
  assert.equal(s.policy.cfg.cliff,undefined)
})

test('experimental correction keeps the original text, wire count and L1 threshold through replay',t=>{
  const home=temp(t), id='correction'
  const items=[answer('x'.repeat(50000)),prompt('now'),answer('y'.repeat(240000))]
  state(home,id,s=>{s.preset='experimental'})
  const send=()=>project(home,id,'input',items,{instance:'one',model:'gpt-5.4',window:258400,autoCompactLimit:100000})
  const edit=(text,correction=false)=>context(home,id,{action:'replace',source:'manual',
    changes:[{start_id:state(home,id).proxy.nodes[0].id,text,correction}]})
  send()
  edit('keep this original '.repeat(1500))
  send()
  edit('correct the file count',true)
  const edited=state(home,id)
  const snapshot=JSON.parse(vault(home,id).get(edited.proxy.snapshot).body)
  assert.equal(edited.proxy.editedWireTokens,67190)
  assert.equal(edited.proxy.nodes.reduce((n,g)=>n+g.tokens,0),67190)
  assert.match(snapshot[0][0].content,/keep this original\nFactual correction: correct the file count/)
  const out=send(), replayed=state(home,id)
  assert.deepEqual(snapshot[0][0],out[0])
  assert.equal(replayed.proxy.wireTokens,67190)
  const floor=s=>ingressPolicy(s,false,{pureRead:true}).threshold
  assert.equal(floor(edited),floor(replayed))
})

for (const frozen of [false,true]) test('native PostCompact revokes a pre-compaction economic grant, frozen='+frozen,t=>{
  const home=temp(t), id='native'
  const items=[answer('x'.repeat(600000)),prompt('go0')]
  const send=()=>project(home,id,'input',items,{instance:'one',model:'gpt-5.4',window:950000})
  send()
  items[1]=prompt('go1')
  send()
  const before=state(home,id).proxy
  assert.equal(before.authorization.mode,'done')
  if (frozen) context(home,id,{action:'freeze',freeze:true})
  handle(home,{session_id:id,hook_event_name:'PostCompact'})
  if (frozen) context(home,id,{action:'freeze',freeze:false})
  const after=state(home,id)
  assert.equal(after.outstanding,undefined)
  assert.equal(after.proxy.authorization,undefined)
  assert.equal(after.proxy.fingerprint,undefined)
  assert.equal(after.proxy.snapshot,before.snapshot)
  assert.equal(after.policy.postFoldRemaining,POST_FOLD_GAP)
  assert.throws(()=>context(home,id,{action:'replace',source:'policy',start_id:before.nodes[0].id,text:'stale'}),
    {appliedToHistory:false})
  assert.equal(state(home,id).edits,undefined)
  assert.deepEqual(vault(home,id).list(),[])
  context(home,id,{action:'preset',preset:'experimental'})
  items[1]=prompt('go2')
  send()
  const next=state(home,id)
  assert.equal(next.policy.postFoldRemaining,POST_FOLD_GAP-1)
  assert.deepEqual(rentTotals(next.policy),[0,0,0,0])
})

test('split SSE cards retain the corresponding usage and cost in either order',()=>{
  for (const type of ['response.incomplete','response.failed','response.cancelled','response.canceled']) {
    const observer=usageObserver(true)
    const frame=payload=>Buffer.from('event: '+type+'\ndata: '+JSON.stringify({response:payload})+'\n\n')
    const sample=observer.push(frame({cost:zero}))
    assert.deepEqual(sample.cost,zero)
    assert.equal(sample.usage,undefined)
    assert.equal(observer.push(frame({usage:{input_tokens:1234}})).usage.input_tokens,1234)
    assert.deepEqual(observer.finish().cost,zero)
  }
  const failed=usageObserver(true)
  failed.push(Buffer.from('data: {"type":"response.failed","response":{"model":"unused"}}\n\n'))
  assert.equal(failed.finish(),undefined)
  const named=usageObserver(true)
  const partial=JSON.stringify({response:{usage:{input_tokens:10}}})
  assert.equal(named.push(Buffer.from('event: response.in_progress\ndata: '+partial+'\n\n')),undefined)
  const data=JSON.stringify({response:{cost:zero}})
  assert.deepEqual(named.push(Buffer.from('event: response.completed\ndata: '+data+'\n\n')).cost,zero)
  assert.equal(named.finish().usage,undefined)
  for (const reverse of [false,true]) {
    const observer=usageObserver(true)
    const rows=[{cost:zero},{model:'gpt-5.4',usage:{input_tokens:1234}}]
    if (reverse) rows.reverse()
    for (const row of rows) observer.push(Buffer.from('data: '+JSON.stringify(row)+'\n\n'))
    const sample=observer.finish()
    assert.deepEqual(sample.cost,zero)
    assert.equal(sample.model,'gpt-5.4')
    assert.equal(sample.usage.input_tokens,1234)
  }
})

for (const format of ['input','messages']) {
  const items=[answer('x'.repeat(160000)),prompt('continue')]
  const route={instance:'proxy',model:'gpt-6-luna',window:120000,autoCompactLimit:100000}
  test(format+' applies upstream zero-cost cards before a policy edit, including streamed responses',async t=>{
    const home=temp(t), server=createProxy({home,upstream:'https://example.org/v1'})
    t.mock.method(server,'address',()=>({port:4567}))
    t.mock.method(https,'request',(_url,_options,respond)=>{
      const outgoing=new EventEmitter()
      outgoing.setTimeout=()=>{}
      outgoing.end=bytes=>{
        const {stream,model}=JSON.parse(bytes)
        const data={model,usage:{input_tokens:40019},cost:zero}
        const event=format==='input' ? {type:'response.completed',response:data} : data
        const text=stream ? 'data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n' : JSON.stringify(data)
        respond(Object.assign(Readable.from([Buffer.from(text)]),{statusCode:200,
          headers:{'content-type':stream?'text/event-stream':'application/json'}}))
      }
      return outgoing
    })
    for (const stream of [false,true]) {
      const id=stream?'stream':'json'
      state(home,id,s=>{s.model=route.model;policy(s).rentDone=1e9})
      const body={model:route.model,[format]:items,stream}
      const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{
        method:'POST',url:format==='input'?'/v1/responses':'/v1/chat/completions',
        headers:{host:'127.0.0.1:4567',session_id:id}
      })
      const res=new PassThrough()
      res.writeHead=code=>{res.statusCode=code}
      res.resume()
      const finished=once(res,'finish')
      server.emit('request',req,res)
      await finished
      assert.equal(res.statusCode,200)
      const s=state(home,id)
      assert.equal(s.proxy.localUpstream,false)
      assert.equal(s.notices,1)
      assert.equal(s.proxy.authorization,undefined)
      assert.deepEqual(s.cost,zero)
      assert.equal(s.policy.cfg.regime,'local')
      assert.deepEqual(rentTotals(s.policy),[0,0,0,0])
      assert.throws(()=>context(home,id,{action:'replace',source:'policy',start_id:s.proxy.nodes[0].id,text:null}),
        /Policy boundary/)
      assert.deepEqual(vault(home,id).list(),[])
    }
  })

  test(format+' keeps an 11,000-byte read alongside a parallel offload and its cached replay',t=>{
    const home=temp(t), small='s'.repeat(11000), big='x'.repeat(160003)
    const calls=[{id:'big',name:'lookup',arguments:'{}'},
      {id:'small',name:'exec_command',arguments:'{"cmd":"cat src/index.js"}'}]
    const chat=format==='messages'
    const start=chat ? [{role:'assistant',tool_calls:calls.map(({id,...fn})=>({id,type:'function',function:fn}))}]
      : calls.map(({id,...fn})=>({type:'function_call',call_id:id,...fn}))
    const outputs=[big,small].map((output,i)=>chat
      ? {role:'tool',tool_call_id:calls[i].id,content:output,exit_code:0}
      : {type:'function_call_output',call_id:calls[i].id,output,exit_code:0})
    for (const reverse of [false,true]) {
      const id=reverse?'reverse':'forward'
      const input=[prompt('now'),...start,...(reverse?[...outputs].reverse():outputs)]
      const send=()=>project(home,id,format,input,{...route,autoCompactLimit:47000})
      for (const out of [send(),send()]) {
        assert.equal(out.at(reverse?-2:-1),outputs[1])
        assert.match(out.at(reverse?-1:-2)[chat?'content':'output'],/shadow:ingress/)
        const s=state(home,id)
        assert.equal(s.archived,1)
        assert.equal(s.proxy.wireTokens,wireGroups(out,format).reduce((n,g)=>n+g.tokens,0))
        assert.equal(s.policy.est.prevLatest,s.proxy.wireTokens)
      }
    }
  })

  test(format+' invalidates economic authorization on a zero-cost retry with identical history',t=>{
    const home=temp(t), id='billing'
    state(home,id,s=>{s.model=route.model;s.explicitRates=[1,0.1,5];policy(s).rentDone=1e9})
    const send=extra=>project(home,id,format,items,{...route,...extra})
    send()
    const first=state(home,id)
    assert.equal(first.proxy.authorization.mode,'done')
    assert.equal(first.policy.cfg.regime,'known_cloud')
    assert.equal(first.proxy.wireTokens,40019)
    assert.deepEqual(send(),items)
    assert.deepEqual(state(home,id).proxy.authorization,first.proxy.authorization)
    assert.equal(state(home,id).steps,first.steps)
    assert.deepEqual(send({cost:zero}),items)
    const next=state(home,id)
    assert.equal(next.steps,first.steps+1)
    assert.equal(next.policy.cfg.regime,'local')
    assert.deepEqual(next.policy.cfg.rates,LOCAL_COMPUTE_RATES)
    assert.equal(next.policy.cfg.cliff,undefined)
    assert.deepEqual(rentTotals(next.policy),[0,0,0,0])
    assert.equal(next.proxy.snapshot,first.proxy.snapshot)
    assert.notEqual(next.proxy.fingerprint,first.proxy.fingerprint)
    assert.equal(next.proxy.authorization,undefined)
    assert.equal(next.strikes,0)
    assert.throws(()=>context(home,id,{action:'replace',source:'policy',start_id:first.proxy.nodes[0].id,text:'stale'}),
      /Policy boundary/)
    assert.deepEqual(vault(home,id).list(),[])
  })

  test(format+' rechecks the same groups on price, preset and effective ceiling changes',t=>{
    const home=temp(t), id='ceiling'
    const send=extra=>project(home,id,format,items,{...route,...extra})
    assert.deepEqual(send(),items)
    const first=state(home,id)
    assert.equal(first.policy.cfg.usableWindow,100000)
    assert.equal(first.policy.est.prevLatest,40019)
    assert.match(send({autoCompactLimit:47000}).at(-1).content,/urgent/)
    const urgent=state(home,id)
    assert.equal(urgent.proxy.authorization.mode,'urgent')
    assert.equal(urgent.steps,first.steps+1)
    assert.equal(urgent.policy.cfg.usableWindow,47000)
    assert.equal(urgent.policy.est.prevLatest,40019)
    assert.deepEqual(send(),items)
    assert.equal(state(home,id).proxy.authorization,undefined)
    const before=state(home,id)
    send({cost:{input:1,cacheRead:0.05,output:5}})
    const repriced=state(home,id)
    assert.equal(repriced.steps,before.steps+1)
    assert.equal(repriced.policy.cfg.regime,before.policy.cfg.regime)
    assert.deepEqual(repriced.policy.cfg.rates,[1,0.05,5])
    context(home,id,{action:'preset',preset:'experimental'})
    send()
    const after=state(home,id)
    assert.equal(after.steps,repriced.steps+1)
    assert.equal(after.policy.cfg.preset,'experimental')
  })

  test(format+' drops pre-fold pressure after disconnect, dead proxy or disable and enable',t=>{
    const home=temp(t)
    const history=[answer('x'.repeat(328000)),answer('z'.repeat(32000)),prompt('next')]
    for (const id of ['disconnect','dead','toggle']) {
      const send=instance=>project(home,id,format,history,{...route,instance,localUpstream:true})
      state(home,id,s=>{s.latest=91027})
      assert.match(send('first').at(-1).content,/urgent/)
      const before=state(home,id)
      assert.equal(before.proxy.wireTokens,90027)
      assert.equal(before.policy.est.prevLatest,91027)
      state(home,id,s=>{s.latestWireTokens=s.proxy.wireTokens})
      context(home,id,{action:'fold',source:'policy',start_id:before.proxy.nodes[0].id,text:'done'})
      send('first')
      const edited=state(home,id)
      assert.equal(edited.proxy.wireTokens,8055)
      assert.equal(edited.policy.est.prevLatest,9055)
      if (id==='disconnect') disconnect(home,id,'first')
      if (id==='dead') state(home,id,s=>{s.proxy.pid=0})
      if (id==='toggle') {
        context(home,id,{action:'disable'})
        assert.deepEqual(send('first'),history)
        context(home,id,{action:'enable'})
      }
      const output=send(id==='toggle' ? 'first' : 'second')
      const after=state(home,id)
      assert.equal(after.steps,edited.steps+1)
      assert.equal(after.proxy.wireTokens,8055)
      assert.equal(after.policy.est.prevLatest,8055)
      assert.equal(after.proxy.authorization,undefined)
      assert.doesNotMatch(output.at(-1).content,/live_compact_notice/)
      assert.equal(effectiveLatest({...after,latest:91027},8055),8055)
    }
  })
}

test('current wire plus nonnegative provider overhead drives ingress and L3 after a large tool result and a fold',t=>{
  const home=temp(t), id='delta'
  const items=[answer('evidence'.repeat(12000)),prompt('continue')]
  const send=input=>project(home,id,'input',input,{instance:'test',localUpstream:true,window:64000,autoCompactLimit:60000})
  send(items)
  state(home,id,s=>{
    s.latestWireTokens=s.proxy.wireTokens
    s.latest=s.latestWireTokens+6000
  })
  const before=state(home,id)
  assert.equal(effectiveLatest(before,null),before.latest)
  assert.equal(effectiveLatest({latest:450},300),450)
  assert.equal(effectiveLatest({latest:450},600),600)
  assert.equal(effectiveLatest({latest:450,latestWireTokens:500},80),80)
  assert.equal(effectiveLatest(before,400),6400)
  const large=[...items,{type:'function_call',call_id:'c',name:'lookup',arguments:'{}'},
    {type:'function_call_output',call_id:'c',output:[{type:'input_text',text:'x'.repeat(80000)}]}]
  const out=send(large)
  assert.match(out.at(-1).content,/urgent/)
  const high=state(home,id)
  assert.equal(high.proxy.wireTokens,high.proxy.nodes.reduce((n,g)=>n+g.tokens,0))
  assert.equal(high.policy.est.prevLatest,high.proxy.wireTokens+6000)
  assert.ok(high.policy.est.prevLatest>48000 && high.policy.est.prevLatest<60000)
  assert.equal(ingressPolicy(high,false,{pureRead:true}).threshold<3072,true)
  context(home,id,{action:'replace',source:'policy',changes:[{start_id:high.proxy.nodes[0].id,text:'done'}]})
  const edited=state(home,id)
  assert.equal(edited.proxy.wireTokens,high.proxy.wireTokens)
  assert.equal(ingressPolicy(edited,false,{pureRead:true}).threshold,3072)
  assert.doesNotMatch(send(large).at(-1).content ?? '',/live_compact_notice/)
  const low=state(home,id)
  assert.equal(low.policy.est.prevLatest,low.proxy.wireTokens+6000)
  assert.ok(low.policy.est.prevLatest<before.latest)
  assert.equal(ingressPolicy(low,false,{pureRead:true}).threshold,3072)
  assert.equal(low.latestWireTokens,before.latestWireTokens)
  assert.equal(low.latest,before.latest)
})

// Exercise the real request handler without binding a port. Deliver two
// upstream responses in reverse order to check both halves of the pairing.
test('loopback proxy records usage against only the matching in-flight wire',async t=>{
  const home=temp(t),id='pair',pending=[]
  const server=createProxy({home,upstream:'http://127.0.0.1:1234/v1'})
  t.mock.method(server,'address',()=>({port:4567}))
  t.mock.method(http,'request',(_url,options,respond)=>{
    const outgoing=new EventEmitter()
    outgoing.setTimeout=()=>{}
    outgoing.end=bytes=>{
      assert.equal(bytes.length,options.headers['content-length'])
      pending.push(input_tokens=>respond(Object.assign(Readable.from([Buffer.from(JSON.stringify({
        model:'gpt-5.4-2026-01-02',usage:{input_tokens},model_auto_compact_token_limit:245000
      }))]),{statusCode:200,headers:{}})))
    }
    return outgoing
  })
  async function start(input) {
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify({model:'gpt-5.4',input}))]),{
      method:'POST',url:'/v1/responses',headers:{host:'127.0.0.1:4567',session_id:id}
    })
    const res=new PassThrough()
    res.writeHead=code=>{res.statusCode=code}
    res.resume()
    const finished=once(res,'finish')
    const prior=pending.length
    server.emit('request',req,res)
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(pending.length,prior+1)
    return {finished,res}
  }
  const first=await start([prompt('q'),answer('small')])
  const older=state(home,id).proxy.wireTokens
  const second=await start([prompt('q'),answer('z'.repeat(30000))])
  const newer=state(home,id).proxy.wireTokens
  assert.ok(newer>older)
  await pending[1](newer+1000)
  await second.finished
  await pending[0](older+2000)
  await first.finished
  const s=state(home,id)
  assert.equal(first.res.statusCode,200)
  assert.equal(second.res.statusCode,200)
  assert.equal(s.proxy.localUpstream,true)
  assert.equal(s.latestWireTokens,newer)
  assert.equal(s.latest,newer+1000)
  assert.equal(s.autoCompactLimit,245000)
  assert.equal(s.samples,1)
  assert.equal(policy(s).cfg.regime,'local')
  const third=await start([prompt('q'),answer('shorter')])
  const next=state(home,id)
  assert.equal(next.policy.est.prevLatest,next.proxy.wireTokens+1000)
  await pending[2](next.proxy.wireTokens+1000)
  await third.finished
  assert.equal(state(home,id).observedRequests,2)
})

for (const [mode,latest,limit] of [['done',50000,4],['urgent',99000,8]]) {
  test('policy '+mode+' caps changes before any archive write and counts commits separately',t=>{
    const home=temp(t), id='batch'
    const items=Array.from({length:10},(_,i)=>answer(i+'x'.repeat(16000)))
    items.push(prompt('continue'))
    state(home,id,s=>{
      Object.assign(s,{model:'gpt-6-luna',latest,window:100000,autoCompactLimit:100000})
      policy(s).rentDone=1e9
    })
    project(home,id,'input',items,{instance:'test'})
    const {authorization,nodes}=state(home,id).proxy
    assert.equal(authorization.mode,mode)
    assert.equal(authorization.maxChanges,limit)
    const replace=count=>context(home,id,{action:'replace',source:'policy',
      changes:nodes.slice(0,count).map(g=>({start_id:g.id,text:'done'}))})
    assert.throws(()=>replace(limit+1),/Policy boundary/)
    assert.deepEqual(vault(home,id).list(),[])
    assert.equal(context(home,id,{action:'stats'}).replacementCalls,0)
    replace(limit)
    const stats=context(home,id,{action:'stats'})
    assert.equal(stats.replacementCalls,1)
    assert.equal(stats.replacements,limit)
  })
}
test('directional arguments reject mixed reads and edits before touching hook or proxy state',t=>{
  const home=temp(t), id='invalid'
  const changes=[{start_id:'r1',text:'single'}]
  for (const action of ['fold','replace']) {
    assert.throws(()=>context(home,id,{action,changes,queries:['search']}),/Omit "queries"/)
    assert.throws(()=>context(home,id,{action,queries:['search']}),/requires "changes"/)
    for (const extra of [{queries:[]},{queries:null},{query:''},{query:'q'},{target:'fold:index'},
      {offset:0},{limit:1},{index:false},{regex:false},{column:0}])
      assert.throws(()=>context(home,id,{action,changes,...extra}),/Omit/)
  }
  for (const action of ['read','find']) {
    for (const extra of [{changes},{changes:[]},{changes:null},{ranges:[]},{text:null},{start_id:'r1'},
      {source:'manual'},{correction:false},{override:false}])
      assert.throws(()=>context(home,id,{action,...extra}),/Omit/)
  }
  assert.deepEqual(fs.readdirSync(home),[])
  project(home,id,'input',[answer('past'),prompt('continue')],{instance:'test'})
  const before=state(home,id)
  assert.throws(()=>context(home,id,{action:'fold',changes,queries:['q']}),/Omit "queries"/)
  const original=before.proxy.nodes[0].id
  for (const action of ['replace','fold'])
    assert.throws(()=>context(home,id,{action,start_id:original,text:'bad',query:'q',target:'fold:index'}),/Omit/)
  assert.deepEqual(state(home,id),before)
  assert.deepEqual(vault(home,id).list(),[])
  const inherited=Object.create({start_id:original})
  inherited.text='bad'
  assert.throws(()=>context(home,id,{action:'replace',changes:[inherited]}),/Unknown start_id/)
  assert.throws(()=>snapshotChangeInputs([{...changes[0],extra:true}]),/Invalid/)
  assert.equal(context(home,id,{action:'stats'}).replacements,0)
})
test('a change accessor is read once, shared objects are frozen snapshots and retries cannot switch the target',t=>{
  const home=temp(t),id='snapshot'
  project(home,id,'input',[answer('first'),answer('second'),prompt('now')],{instance:'test'})
  const [first,second]=state(home,id).proxy.nodes
  let fields=0,texts=0,arrays=0
  const item={get start_id(){ return fields++ ? second.id : first.id },get text(){ return texts++ ? 'wrong' : 'right' }}
  const frozen=snapshotChangeInputs([item,item])
  assert.ok(Object.isFrozen(frozen) && Object.isFrozen(frozen[0]) && frozen[0]===frozen[1])
  assert.deepEqual([fields,texts],[1,1])
  fields=texts=0
  const result=context(home,id,{action:'replace',source:'manual',get changes(){ arrays++;return [item] }})
  assert.deepEqual([fields,texts,arrays],[1,1,1])
  assert.deepEqual(result.changes[0].sources,[first.id])
  assert.equal(state(home,id).edits[0].text,'right')
})

test('the working tree contains no restricted preview identifiers',()=>{
  const restricted=new RegExp(String.fromCharCode(115,116,101,112)+'-?5|'+String.fromCharCode(50,54,49,50,50,51),'i')
  const matches=[]
  function check(dir) {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (entry.name==='.git' || entry.name==='node_modules') continue
      const path=join(dir,entry.name)
      if (entry.isDirectory()) check(path)
      else if (entry.isFile() && !entry.name.endsWith('.png') && restricted.test(fs.readFileSync(path,'utf8')))
        matches.push(path)
    }
  }
  check('.')
  assert.deepEqual(matches,[])
})
