import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { handle } from '../src/index.js'
import { evaluateRewrite } from '../src/shell-runner.js'
import { isWithinDir, normalizeComparablePath, realPath, samePath, state, targetId, vault } from '../src/shadow.js'
import { readTelemetry } from '../src/telemetry.js'
import { context } from '../src/context.js'
import { doctor } from '../src/manager.js'
import { temp } from '../scripts/helpers.js'

const posix = {skip:process.platform==='win32'}
const pre = command=>({hook_event_name:'PreToolUse',session_id:'one',tool_name:'Bash',tool_input:{command}})
const bypass = command=>({...pre(command),permission_mode:'bypassPermissions'})
test('raw shell tools preserve the command key and execution options, Bash emits command only',t=>{
  const home=temp(t), cwd=join(home,'nested')
  fs.mkdirSync(cwd)
  fs.writeFileSync(join(cwd,'probe'),'x'.repeat(65536))
  for (const tool_name of ['exec_command','tools.exec_command','shell_command']) {
    for (const key of ['cmd','command']) {
      const tool_input={[key]:'cat probe',workdir:cwd,yield_time_ms:500,max_output_tokens:2000}
      const x={...pre(''),cwd:home,tool_name,tool_input,permission_mode:'acceptEdits'}
      for (const win of [true,false]) {
        const out=handle(home,x,win).hookSpecificOutput
        assert.equal(out?.permissionDecision,'allow')
        assert.match(out.updatedInput[key],/shell-runner\.js/)
        assert.deepEqual(out.updatedInput,{...tool_input,[key]:out.updatedInput[key]})
        assert.equal(tool_input[key],'cat probe')
      }
      for (const extra of [{workdir:home},{tty:true},{run_in_background:true},{sandbox_permissions:'require_escalated'},
        {shell:'custom'},{env:{}},{cmd:'cat probe',command:'git status'}])
        assert.deepEqual(handle(home,{...x,tool_input:{...tool_input,...extra}}),{})
    }
  }
  const x={...pre(''),cwd,tool_input:{command:'cat probe',description:'read locally'}}
  assert.deepEqual(Object.keys(handle(home,x).hookSpecificOutput.updatedInput),['command'])
  assert.deepEqual(handle(home,{...x,tool_input:{cmd:'cat probe'}}),{})
})
test('remote shell targets skip local size probes and rewrites in every permission path',t=>{
  const home=temp(t), file='private-probe.txt', path=join(home,file)
  fs.writeFileSync(path,'x'.repeat(65536))
  // Keep the runner's named ESM import in sync with the spy and its cleanup.
  const stat=t.mock.method(fs,'lstatSync')
  syncBuiltinESMExports()
  t.after(()=>{ stat.mock.restore(); syncBuiltinESMExports() })
  const probed=()=>stat.mock.calls.some(call=>call.arguments[0]===path)
  const local={...pre('cat '+file),cwd:home,tool_target_is_remote:false}
  assert.equal(evaluateRewrite(home,local,{},false).reason,'rewritten')
  assert.ok(probed())

  for (const win of [false,true]) for (const permission_mode of ['default','acceptEdits','bypassPermissions']) {
    for (const tool_name of ['Bash','exec_command','tools.exec_command','shell_command']) {
      for (const key of tool_name==='Bash'?['command']:['cmd','command']) {
        const x={...local,tool_target_is_remote:true,tool_name,permission_mode,
          tool_input:{[key]:'cat '+file,description:'private-value'}}
        stat.mock.resetCalls()
        const result=evaluateRewrite(home,x,{},win)
        assert.equal(stat.mock.callCount(),0)
        assert.deepEqual(result,{reason:'not-eligible-for-rewrite'})
        assert.deepEqual(handle(home,x,win),{})
        assert.equal(probed(),false)
        const last=context(home,x.session_id,{action:'stats'}).lastPreToolUse
        assert.deepEqual(last,{at:last.at,toolName:tool_name,inputKeys:[key,'description'],
          permissionMode:permission_mode,rewrote:false,permissionDecision:null,reason:'not-eligible-for-rewrite'})
      }
    }
    if (permission_mode==='bypassPermissions')
      assert.deepEqual(handle(home,{...bypass('git status'),tool_target_is_remote:true},win),{})
  }
})
test('stats expose a single sanitized PreToolUse decision and preserve the last hook error',t=>{
  const home=temp(t), session_id='private-session', file='private-probe.txt'
  fs.writeFileSync(join(home,file),'x'.repeat(65536))
  fs.writeFileSync(join(home,'tiny'),'x')
  const x={...pre(''),session_id,cwd:home,permission_mode:'default',tool_name:'tools.exec_command',
    tool_input:{cmd:'cat '+file,workdir:home,yield_time_ms:300,description:'private-value'}}
  const stats=()=>context(home,session_id,{action:'stats'})
  assert.equal(stats().lastPreToolUse,undefined)
  const error={event:'PreCompact',message:'Foreign rollout',at:1000}
  state(home,session_id,s=>{s.lastHookError=error})
  const start=Date.now()
  assert.equal(handle(home,x,true).hookSpecificOutput.permissionDecision,'allow')
  const {lastPreToolUse:last,lastHookError}=stats()
  assert.ok(last.at>=start && last.at<=Date.now())
  assert.deepEqual(last,{at:last.at,toolName:'tools.exec_command',inputKeys:['cmd','workdir','yield_time_ms','description'],
    permissionMode:'default',rewrote:true,permissionDecision:'allow',reason:'rewritten'})
  assert.deepEqual(lastHookError,error)
  for (const [change,reason] of [
    [{tool_name:home,permission_mode:'private-mode',tool_input:{[file]:session_id,[home]:'private-value'}},'unsupported-tool'],
    [{tool_input:{cmd:42}},'invalid-command'],[{tool_input:{cmd:'cat '+file,tty:true}},'tty-or-background'],
    [{tool_input:{cmd:'codex-live-compact stats'}},'self-command'],[{tool_input:{cmd:'X'.repeat(24001)}},'too-long'],
    [{tool_input:{cmd:'git status'}},'not-eligible-for-rewrite'],[{tool_input:{cmd:'cat missing'}},'not-eligible-for-rewrite'],
    [{tool_input:{cmd:'cat tiny'}},'small-file']
  ]) {
    assert.deepEqual(handle(home,{...x,...change},true),{})
    const info=stats().lastPreToolUse
    assert.equal(info.reason,reason)
    assert.equal(info.rewrote,false)
    assert.equal(info.permissionDecision,null)
    for (const secret of [file,home,session_id,'private-','cat ','git status']) assert.ok(!JSON.stringify(info).includes(secret))
  }
  context(home,session_id,{action:'freeze',freeze:true})
  assert.deepEqual(handle(home,x),{})
  assert.equal(stats().lastPreToolUse.reason,'frozen')
  assert.deepEqual(stats().lastHookError,error)
  state(home,session_id,s=>{s.lastHookError={event:session_id,message:'open '+join(home,file),at:1000}})
  assert.deepEqual(stats().lastHookError,{event:'unknown',message:'Hook processing failed',at:1000})
})
test('review_only evaluates the rewrite without creating a vault or changing live session state',t=>{
  const home=temp(t)
  fs.writeFileSync(join(home,'probe'),'x'.repeat(65536))
  const x={...pre('cat probe'),review_only:true,cwd:home,token_usage:{input_tokens:127000}}
  const review=handle(home,x,true)
  assert.equal(review.hookSpecificOutput.permissionDecision,'allow')
  assert.equal(review.hookSpecificOutput.additionalContext,undefined)
  assert.deepEqual(fs.readdirSync(home),['probe'])
  handle(home,pre('git status'))
  const before=state(home,'one')
  assert.deepEqual(handle(home,x,true),review)
  assert.deepEqual(state(home,'one'),before)
  state(home,'one',s=>{s.disabled=true})
  assert.deepEqual(handle(home,x,true),{})
  assert.deepEqual(state(home,'one'),{...before,disabled:true})
})
test('no auto-approval of shell expressions, interactive, tiny or daemon commands', t=>{
  const home=temp(t)
  for (const cmd of ['echo hi','cat','cat -','cat x && echo y','cat $(ls)','tail -f a','npm start &','vim a','node','git diff --output=foo','cat /dev/tty','rg a b --pre=x'])
    assert.deepEqual(handle(home,pre(cmd)),{},cmd)
  assert.deepEqual(handle(home,{...pre('cat foo'),tool_input:{command:'cat foo',tty:true}}),{})
  for (const permission_mode of [undefined,'default','acceptEdits','bypasspermissions','unknown'])
    for (const cmd of ['python3 script.py','cat a && cat b','echo $(whoami)','cat a > b','touch a','npm start','node --eval hi','pytest --pdb','cat a\nrm b','cat a; cat b','cat x | cat','cat x \x60id\x60'])
      assert.deepEqual(handle(home,{...pre(cmd),permission_mode}),{},cmd)
})
test('bypassPermissions wraps general foreground work and distinguishes redirections from jobs',posix,t=>{
  const home=temp(t)
  fs.writeFileSync(join(home,'small file'),'x'.repeat(6200))
  for (const cmd of ['python3 script.py','python script.py','for i in 1 2; do cat f; done','pytest',
    'node -e "console.log(123)"','npm test','cargo build','go test ./...','curl "https://example.org/?x=1&y=2"',
    'cmd 2>&1','cmd >&2','cmd &>file','cmd &>>file','cmd <&0','cmd && cmd','cmd \\&',"cmd 'a&b'",
    'pwd && cat big','mkdir a; echo "$HOME" | wc','cat missing','cat "small file" small\\ file',
    'true\npython3 x','echo ' + 'x'.repeat(23995)]) {
    const out=handle(home,{...bypass(cmd),cwd:home}).hookSpecificOutput
    assert.equal(out?.permissionDecision,'allow',cmd)
    assert.match(out.updatedInput.command,/shell-runner\.js/)
  }
})
test('bypassPermissions keeps interactive, background, recursive and known tiny commands native',t=>{
  const home=temp(t)
  fs.writeFileSync(join(home,'small file'),'x'.repeat(2599))
  for (const cmd of [null,42,'',' \n','cmd\0x','x'.repeat(24001),'cmd &','cmd & echo x','cmd 2>&1 &',
    'python3 -m http.server 8000 &','python3 -m http.server 8000','nohup foo','foo; disown','npm run dev &',
    'npx vite','vite dev --port 3000','next dev','webpack-dev-server','vim file','x | less','sudo x',
    'ssh host','cat /dev/tty','node ./shell-runner.js','codex-live-compact stats','cat live-compact/a',
    'pwd','true','false','sleep 0.1','mkdir foo','rmdir foo','rm f','mv a b','cp x y','chmod 600 f',
    'touch foo','rm *.tmp','sleep "$delay"','mkdir "a|b"','cat "small file"','cat -- small\\ file "small file"',
    'cat -n','cat --','node','python3','tail -f log'])
    assert.deepEqual(handle(home,{...bypass(cmd),cwd:home}),{},String(cmd))
  const req=bypass('python3 script.py')
  for (const flag of ['tty','run_in_background'])
    assert.deepEqual(handle(home,{...req,tool_input:{...req.tool_input,[flag]:true}}),{})
  assert.deepEqual(handle(home,{...req,tool_name:'Other'}),{})
})
test('hook process stdout rewrites real simple reads, preserves cwd and exact small output',posix,t=>{
  const home=temp(t)
  const env={...process.env,CODEX_HOME:home}
  const log='one two three\n'.repeat(4500)
  fs.writeFileSync(join(home,'data.log'),log)
  const result=spawnSync(process.execPath,['src/index.js',home],{env,input:JSON.stringify({...pre('cat data.log'),cwd:home}),encoding:'utf8'})
  const out=JSON.parse(result.stdout).hookSpecificOutput
  assert.equal(out.permissionDecision,'allow')
  assert.equal(out.hookEventName,'PreToolUse')
  const run=()=>spawnSync('/bin/sh',['-c',out.updatedInput.command],{cwd:home,env,encoding:'utf8'})
  fs.writeFileSync(join(home,'data.log'),'a\r\n🙂b')
  assert.equal(run().stdout,'a\r\n🙂b')
  fs.writeFileSync(join(home,'data.log'),log)
  const r=run()
  assert.equal(r.status,0)
  assert.match(r.stdout,/shadow:ingress:/)
  assert.equal(vault(home,'one').get(r.stdout.match(/ingress:[a-f0-9]{32}/)[0]).body.toString(),log)
})
test('runner preserves exit, signal and stream identity below threshold',posix,t=>{
  const home=temp(t)
  const run=cmd=>spawnSync(process.execPath,['src/shell-runner.js',home,'s',cmd],
    {env:{...process.env,CODEX_HOME:home,SHELL:'/bin/sh'},encoding:'utf8'})
  const p=run('printf alpha; printf beta >&2; exit 17')
  assert.equal(p.status,17)
  assert.equal(p.stdout,'alpha')
  assert.equal(p.stderr,'beta')
  assert.equal(run('kill -TERM $$').signal,'SIGTERM')
})
test('foreground exit bounds inherited pipes and archives the complete long line',posix,t=>{
  const home=temp(t)
  const req=bypass("sh -c '(sleep 30) & echo $! > sleeper.pid; printf \"%07000d\\n\" 0'")
  const cmd=handle(home,req).hookSpecificOutput.updatedInput.command
  const start=performance.now()
  let p,elapsed
  try {
    p=spawnSync('/bin/sh',['-c',cmd],{cwd:home,encoding:'utf8',timeout:2500,killSignal:'SIGKILL',
      env:{...process.env,CODEX_HOME:home,SHELL:'/bin/sh'}})
    elapsed=performance.now()-start
  } finally {
    const file=join(home,'sleeper.pid')
    if (fs.existsSync(file)) {
      const pid=Number(fs.readFileSync(file,'utf8'))
      if (pid>1) try { process.kill(pid,'SIGTERM') } catch (e) { if (e.code!=='ESRCH') throw e }
    }
  }
  assert.equal(p.status,0,p.error?.message || p.stderr)
  assert.ok(elapsed<1000,'runner took '+elapsed+' ms')
  t.diagnostic('inherited pipe elapsed '+elapsed.toFixed(1)+' ms')
  const v=vault(home,'one'),[{target}]=v.list()
  assert.equal(v.get(target).body.toString(),'0'.repeat(7000)+'\n')
  assert.ok(p.stdout.includes('Recall omitted lines via live_compact_context: {"action":"read","target":"'+
    target+'#L30-L150"} or {"action":"find","target":"'+target+'","query":"..."}'))
})
test('pipe timeout starts after exit and preserves failed foreground status',posix,t=>{
  const home=temp(t)
  const p=spawnSync(process.execPath,['src/shell-runner.js',home,'one',
    '(sleep 1) & sleep 0.3; printf late >&2; exit 19'],
    {env:{...process.env,CODEX_HOME:home,SHELL:'/bin/sh'},timeout:2500,encoding:'utf8'})
  assert.equal(p.status,19)
  assert.equal(p.stderr,'late')
})
test('MCP delivered JSON retained without false savings or unmeasured notices',t=>{
  const home=temp(t)
  const req={session_id:'one',hook_event_name:'PostToolUse',tool_name:'mcp__other__log',
    tool_response:{content:[{type:'text',text:'x'.repeat(70000)}]}}
  const first=handle(home,req).hookSpecificOutput
  assert.ok(!('updatedMCPToolOutput' in first))
  assert.match(first.additionalContext,/shadow:ingress/)
  assert.doesNotMatch(first.additionalContext,/live_compact_notice/)
  const v=vault(home,'one')
  assert.deepEqual(JSON.parse(v.get(v.list()[0].target).body),req.tool_response)
  assert.doesNotMatch(handle(home,req).hookSpecificOutput.additionalContext,/live_compact_notice/)
  assert.equal(context(home,'one',{action:'stats'}).savedBytes,0)
  assert.deepEqual(handle(home,{...req,tool_name:'mcp__live_compact__live_compact_context'}),{})
})
test('native snapshot captures exact lines, edited paths, errors and ancestry, map injected once',t=>{
  const home=temp(t),id='child'
  const parent=targetId('ingress')
  vault(home,'parent').put(parent,'parent line\n')
  const d=join(home,'sessions')
  fs.mkdirSync(d)
  const transcript_path=join(d,'rollout-test-child.jsonl')
  const payloads=[{id,forked_from_id:'parent'},{type:'task_started',turn_id:'T'},
    {type:'custom_tool_call',name:'apply_patch',input:'*** Update File: src/foo.js\n@@'},
    {type:'item_completed',item:{type:'CommandExecution',command:['sh','-c','npm test'],exit_code:1}},
    {type:'function_call_output',output:'error '+parent}]
  const raw=payloads.map((payload,i)=>JSON.stringify({type:i?'event_msg':'session_meta',payload})).join('\n')+'\n'
  fs.writeFileSync(transcript_path,raw)
  const hook=hook_event_name=>handle(home,{session_id:id,transcript_path,hook_event_name})
  hook('SessionStart')
  assert.deepEqual(hook('PreCompact'),{})
  assert.deepEqual(hook('PostCompact'),{})
  const injected=hook('UserPromptSubmit').hookSpecificOutput.additionalContext
  for (const marker of ['<penro_directory>','src/foo.js','npm test','error',parent,'#L4-L4','turn T']) assert.ok(injected.includes(marker))
  assert.deepEqual([...injected.matchAll(/#L(\d+)-L/g)].map(m=>Number(m[1])),[1,2,3,4,5])
  assert.deepEqual(hook('UserPromptSubmit'),{})
  const v=vault(home,id),target=v.list()[0].target
  assert.equal(v.get(target).body.toString(),raw)
  assert.equal(context(home,id,{action:'read',target:target+'#L4-L4'}).lines[0].text,raw.split('\n')[3])
  assert.equal(context(home,id,{action:'find',query:'parent line'}).hits[0].target,parent)
  assert.throws(()=>handle(home,{hook_event_name:'PreCompact',session_id:'wrong',transcript_path}))
})
test('directory keeps recent entries within budget and displays numeric physical line order',t=>{
  const home=temp(t),id='s',target=targetId('compact')
  const index=Array.from({length:110},(_,i)=>target+'#L'+(i+1)+'-L'+(i+1)+' command '+'x'.repeat(40))
  vault(home,id).put(target,'data',{index})
  state(home,id,s=>{s.ready=target})
  const text=handle(home,{session_id:id,hook_event_name:'SessionStart'}).hookSpecificOutput.additionalContext
  const lines=text.split('\n').slice(1,-1)
  assert.ok(lines.join('\n').length<=2800)
  assert.equal(lines[0],index[0])
  assert.ok(lines.length>13 && lines.length<index.length)
  assert.deepEqual(lines.slice(2),index.slice(2-lines.length))
})
test('stdio MCP discovery, scoped read, ranges, find, regex, checkpoint, fold and stats',t=>{
  const home=temp(t),id='one',key=targetId('ingress')
  vault(home,id).put(key,'zero\nNeedle-82\nTest\nneedle-91\n')
  const call=(args,threadId=id)=>({method:'tools/call',params:{name:'live_compact_context',arguments:args,_meta:{threadId}}})
  const messages=[{method:'initialize'},{method:'tools/list'},call({action:'read',target:key+'#L2-L4',query:'/NEEDLE-\\d+/i'}),
    call({action:'find',target:'ingress:',query:'82'}),call({action:'checkpoint',summary:'summary A'}),
    call({action:'fold',summary:'summary B'}),call({action:'read',target:'fold:index'}),call({action:'stats'}),
    call({action:'read',target:key},'other'),call({action:'read',target:key},null),
    call({action:'read',target:key,offset:1,limit:1})]
  messages.unshift({method:'server/discover'})
  messages.push({method:'resources/list'},{method:'resources/templates/list'},{method:'unknown'})
  const input=messages.map((m,id)=>JSON.stringify({jsonrpc:'2.0',id,...m})).join('\n')+'\n'
  const p=spawnSync(process.execPath,[resolve('src/mcp-server.js'),home],{input,encoding:'utf8',env:{...process.env,CODEX_HOME:home}})
  assert.equal(p.status,0,p.stderr)
  const replies=p.stdout.trim().split('\n').map(l=>JSON.parse(l))
  assert.deepEqual(replies.shift(),{jsonrpc:'2.0',id:0,result:{}})
  assert.equal(replies.pop().error.code,-32601)
  assert.deepEqual(replies.pop().result,{resourceTemplates:[]})
  assert.deepEqual(replies.pop().result,{resources:[]})
  const results=replies.map(r=>r.result)
  assert.equal(results[0].protocolVersion,'2025-06-18')
  assert.equal(results[1].tools[0].name,'live_compact_context')
  const get=i=>JSON.parse(results[i].content[0].text)
  assert.deepEqual(get(2).lines.map(l=>l.line),[2,4])
  assert.equal(get(3).hits[0].line,2)
  for (const i of [4,5]) assert.ok(JSON.stringify(get(6)).includes(get(i).target))
  assert.equal(get(7).checkpoints,2)
  assert.equal(get(7).recallHits,2)
  for (const i of [8,9]) assert.equal(results[i].isError,true)
  assert.equal(get(10).lines[0].text,'Needle-82')
})
test('doctor probes macOS apps in order only for missing PATH codex without an override',posix,t=>{
  const home=temp(t)
  const {PATH,CODEX_BIN}=process.env
  t.after(()=>{
    process.env.PATH=PATH
    if (CODEX_BIN===undefined) delete process.env.CODEX_BIN
    else process.env.CODEX_BIN=CODEX_BIN
  })
  delete process.env.CODEX_BIN
  process.env.PATH=home
  const first=join(home,'ChatGPT'),second=join(home,'CodexApp'),bin=join(home,'codex')
  const options={platform:'darwin',candidates:[join(home,'missing'),first,second]}
  const check=()=>doctor(home,options)
  fs.writeFileSync(first,'#!/bin/sh\necho first\n',{mode:0o600})
  fs.writeFileSync(second,'#!/bin/sh\necho second\n',{mode:0o700})
  assert.equal(check().version,'second')
  fs.chmodSync(first,0o700)
  assert.equal(check().version,'first')
  assert.equal(doctor(home,{...options,platform:'linux'}).checks.binary,false)
  process.env.CODEX_BIN=bin
  assert.equal(check().checks.binary,false)
  delete process.env.CODEX_BIN
  fs.writeFileSync(bin,'#!/bin/sh\nexit 1\n',{mode:0o700})
  assert.equal(check().checks.binary,false)
  fs.writeFileSync(bin,'#!/bin/sh\necho path\n')
  assert.equal(check().version,'path')
  process.env.CODEX_BIN=second
  assert.equal(check().version,'second')
})
test('long lines resume at column and target validation fails closed',t=>{
  const home=temp(t),key=targetId('compact')
  vault(home,'x').put(key,'a'.repeat(27000))
  const read=extra=>context(home,'x',{action:'read',target:key,...extra})
  assert.equal(read().nextColumn,24000)
  assert.equal(read({column:24000}).lines[0].text.length,3000)
  assert.throws(()=>read({target:'fold:../bad'}))
  assert.throws(()=>read({query:'/[a-/'}))
  assert.throws(()=>read({target:key+'#L9-L2'}))
})
test('known tiny reads, special paths and unsupported commands stay native',posix,t=>{
  const home=temp(t)
  fs.writeFileSync(join(home,'small'),'abc')
  fs.writeFileSync(join(home,'big'),'x'.repeat(20000))
  fs.symlinkSync(join(home,'big'),join(home,'link'))
  const run=cmd=>handle(home,{...pre(cmd),cwd:home})
  for (const cmd of ['cat small','cat link','cat nowhere','git show --output=a','rg --pre aa bb','cat .'])
    assert.deepEqual(run(cmd),{})
  assert.match(run('cat big').hookSpecificOutput.updatedInput.command,/cat big/)
})
test('mismatched compact completion cannot surface an older snapshot',t=>{
  const home=temp(t),id='s'
  const dir=join(home,'sessions')
  fs.mkdirSync(dir)
  const path=join(dir,'rollout-s.jsonl')
  fs.writeFileSync(path,JSON.stringify({type:'session_meta',payload:{id}})+'\n')
  const hook=(event,turn)=>handle(home,{hook_event_name:event,turn_id:turn,session_id:id,transcript_path:path})
  hook('PreCompact','old')
  hook('PostCompact','new')
  assert.deepEqual(hook('SessionStart','new'),{})
  assert.equal(state(home,id).pending,undefined)
})
test('append-only notices require measured pressure and reset only after PostCompact',t=>{
  const home=temp(t)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const hook=(hook_event_name,extra={})=>handle(home,{session_id:'s',hook_event_name,...extra})
  assert.deepEqual(hook('PostToolUse',{tool_name:'Bash',tool_response:'a'.repeat(90000)}),{})
  hook('UserPromptSubmit',{prompt:'next'})
  const request=(input_tokens,model_context_window=1000000)=>hook('PostModelRequest',
    {model_context_window,token_usage:{input_tokens,output_tokens:1}})
  for (let i=0;i<30;i++) {
    now+=121000
    assert.deepEqual(request(23000),{})
  }
  assert.deepEqual(request(719999),{})
  assert.match(request(720000).hookSpecificOutput.additionalContext,/live_compact_notice>.*checkpoint/)
  hook('UserPromptSubmit',{prompt:'more'})
  for (let i=0;i<30;i++) {
    now+=121000
    assert.deepEqual(request(990000),{})
  }
  assert.equal(state(home,'s').notices,1)
  hook('PostCompact')
  assert.deepEqual(hook('PostToolUse',{tool_name:'Bash',tool_response:'a'.repeat(90000)}),{})
  assert.match(request(900000).hookSpecificOutput.additionalContext,/live_compact_notice/)
  assert.equal(state(home,'s').notices,2)
})
test('braking margin alone can trigger an early checkpoint on a smaller window',t=>{
  const home=temp(t)
  const request=input_tokens=>handle(home,{session_id:'s',hook_event_name:'PreToolUse',
    model_context_window:60000,token_usage:{input_tokens}})
  assert.deepEqual(request(38999),{})
  assert.equal(state(home,'s').brakingMargin,12000)
  assert.match(request(39000).hookSpecificOutput.additionalContext,/live_compact_notice/)
})
test('skill discovery is scoped to actual archive markers or explicit questions',()=>{
  const description=fs.readFileSync('plugins/live-compact/skills/live-compact/SKILL.md','utf8')
    .split('\n').find(line=>line.startsWith('description:'))
  assert.match(description,/only when.*\[shadow:\.\.\.\].*<penro_directory>.*explicitly asks about Live Compact/)
})
test('CLI hook runtime failures record sanitized lastHookError in session stats',t=>{
  const home=temp(t),dir=join(home,'sessions')
  fs.mkdirSync(dir)
  const transcript_path=join(dir,'rollout-s.jsonl')
  fs.writeFileSync(transcript_path,JSON.stringify({type:'session_meta',payload:{id:'expected'}})+'\n')
  const p=spawnSync(process.execPath,['src/index.js',home],{
    encoding:'utf8',
    input:JSON.stringify({hook_event_name:'PreCompact',session_id:'wrong',transcript_path})
  })
  assert.equal(p.status,0,p.stderr)
  assert.match(JSON.parse(p.stdout).systemMessage,/could not process/i)
  const info=context(home,'wrong',{action:'stats'})
  assert.equal(info.lastHookError.event,'PreCompact')
  assert.match(info.lastHookError.message,/Foreign rollout/i)
})
test('Windows extended-length (\\\\?\\) and case-variant rollout paths normalize safely',()=>{
  const dir='C:\\Work\\Alice\\.codex\\sessions'
  const verbatim='\\\\?\\C:\\Work\\Alice\\.codex\\sessions\\2026\\12\\26\\rollout-abc.jsonl'
  const lower='\\\\?\\c:\\work\\alice\\.codex\\sessions\\2026\\12\\26\\rollout-abc.jsonl'
  assert.equal(normalizeComparablePath(verbatim,'win32'),normalizeComparablePath('C:\\Work\\Alice\\.codex\\sessions\\2026\\12\\26\\rollout-abc.jsonl','win32'))
  assert.equal(isWithinDir(verbatim,dir,'win32'),true)
  assert.equal(isWithinDir(lower,dir,'win32'),true)
  assert.equal(isWithinDir('\\\\?\\UNC\\srv\\share\\.codex\\sessions\\rollout-abc.jsonl','\\\\srv\\share\\.codex\\sessions','win32'),true)
  assert.equal(samePath('\\\\?\\C:\\Work\\src\\index.js','c:\\work\\src\\index.js','win32'),true)
  // Security boundaries stay intact: traversal, sibling prefix, foreign drive, and device namespace are still rejected.
  assert.equal(isWithinDir('\\\\?\\C:\\Work\\Alice\\.codex\\sessions\\..\\other\\rollout-abc.jsonl',dir,'win32'),false)
  assert.equal(isWithinDir('\\\\?\\C:\\Work\\Alice\\.codex\\sessions-evil\\rollout-abc.jsonl',dir,'win32'),false)
  assert.equal(isWithinDir('\\\\?\\D:\\Work\\Alice\\.codex\\sessions\\rollout-abc.jsonl',dir,'win32'),false)
  assert.equal(isWithinDir('\\\\.\\C:\\Work\\Alice\\.codex\\sessions\\rollout-abc.jsonl',dir,'win32'),false)
})
test('PreCompact and readTelemetry accept real Windows \\\\?\\ verbatim rollout paths',{skip:process.platform!=='win32'},t=>{
  const home=temp(t),id='win_verbatim',dir=join(home,'sessions','2026','12','26')
  fs.mkdirSync(dir,{recursive:true})
  const rawPath=join(dir,'rollout-2026-12-26-'+id+'.jsonl')
  const raw=[
    JSON.stringify({type:'session_meta',payload:{id,model:'gpt-6.3-astra'}}),
    JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{model_context_window:258400,last_token_usage:{input_tokens:12345,cached_input_tokens:10000,output_tokens:200}}}})
  ].join('\n')+'\n'
  fs.writeFileSync(rawPath,raw)
  const canon=realPath(rawPath)
  const verbatim=canon.startsWith('\\\\?\\')?canon:'\\\\?\\'+canon
  assert.deepEqual(handle(home,{hook_event_name:'PreCompact',turn_id:'t1',session_id:id,transcript_path:verbatim}),{})
  assert.deepEqual(handle(home,{hook_event_name:'PostCompact',turn_id:'t1',session_id:id,transcript_path:verbatim}),{})
  const info=context(home,id,{action:'stats'})
  assert.equal(info.compactions,1)
  assert.equal(info.retained,1)
  assert.equal(info.lastHookError,undefined)
  const tel=readTelemetry(home,{session_id:id,transcript_path:verbatim})
  assert.equal(tel.window,258400)
  assert.equal(tel.usage.input_tokens,12345)
})
