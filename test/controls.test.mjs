import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { temp } from '../scripts/helpers.js'
import { handle } from '../src/index.js'
import { events } from '../src/bundle.js'
import { context } from '../src/context.js'
import { archive } from '../src/ingress.js'
import { rewrite } from '../src/shell-runner.js'
import { state } from '../src/shadow.js'

function cli(home,...args) {
  return spawnSync(process.execPath,['bin/codex-live-compact.js',...args,'--codex-home',home,'--json'],{encoding:'utf8'})
}

test('MCP discovery documents both range forms, paging and session toggles',t=>{
  const home=temp(t)
  const input=[{method:'initialize'},{method:'tools/list'},...['disable','stats','enable','stats'].map(action=>({
    method:'tools/call',params:{name:'live_compact_context',arguments:{action},_meta:{threadId:'one'}}
  }))].map((m,id)=>JSON.stringify({id,jsonrpc:'2.0',...m})).join('\n')+'\n'
  const proc=spawnSync(process.execPath,['src/mcp-server.js',home],{input,encoding:'utf8'})
  assert.equal(proc.status,0,proc.stderr)
  const [init,list,...results]=proc.stdout.trim().split('\n').map(line=>JSON.parse(line).result)
  assert.equal(init.serverInfo.version,'0.3.2')
  const schema=list.tools[0].inputSchema.properties
  for (const fields of [schema,schema.changes.items.properties]) {
    for (const name of ['start_id','end_id']) {
      assert.match(fields[name].description,/A\.\.B.*start_id.*end_id/)
      assert.equal(fields[name].pattern,undefined)
    }
  }
  assert.equal(schema.limit.maximum,400)
  assert.match(schema.limit.description,/120/)
  for (const action of ['disable','enable']) assert.ok(schema.action.enum.includes(action))
  assert.deepEqual(results.map(r=>JSON.parse(r.content[0].text).disabled),[true,true,false,false])
})

test('CLI and MCP share isolated disable state, skipping every hook and policy feedback',t=>{
  const home=temp(t)
  const key=context(home,'one',{action:'checkpoint',summary:'kept evidence'}).target
  const run=command=>JSON.parse(cli(home,command,'--session','one').stdout)
  assert.equal(cli(home,'disable').status,1)
  assert.equal(cli(home,'enable','--session','../bad').status,1)
  assert.deepEqual(run('disable'),{disabled:true})
  assert.equal(run('disable').disabled,true)
  const before=state(home,'one')
  const x={session_id:'one',tool_name:'Bash',tool_input:{command:'npm test'},permission_mode:'bypassPermissions',
    token_usage:{input_tokens:127000}}
  for (const hook_event_name of events) assert.deepEqual(handle(home,{...x,hook_event_name,
    tool_response:'x'.repeat(14000)}),{},hook_event_name)
  assert.deepEqual(handle(home,{...x,hook_event_name:'PostToolUse',tool_name:'mcp__other',
    tool_response:{content:'x'.repeat(70000)}}),{})
  assert.equal(rewrite(home,x),undefined)
  assert.equal(archive(home,'one',Buffer.alloc(64000,97)),undefined)
  const {lastPreToolUse,...after}=state(home,'one')
  assert.equal(lastPreToolUse.reason,'disabled')
  assert.deepEqual(after,before)
  assert.ok(handle(home,{...x,session_id:'two',hook_event_name:'PreToolUse'}).hookSpecificOutput.updatedInput)
  assert.equal(run('stats').disabled,true)
  const sessions=JSON.parse(cli(home,'stats').stdout).sessions
  assert.deepEqual(Object.fromEntries(sessions.map(s=>[s.session,s.disabled])),{one:true,two:false})
  const ctx=(action,extra)=>context(home,'one',{action,...extra})
  assert.match(JSON.stringify(ctx('read',{target:key})),/kept evidence/)
  assert.equal(ctx('find',{query:'kept evidence'}).hits[0].target,key)
  assert.equal(state(home,'one').policy,undefined)
  for (const action of ['fold','replace','checkpoint']) assert.throws(()=>ctx(action,{summary:'skip'}),/disabled/)
  assert.deepEqual(ctx('enable'),{disabled:false})
  assert.ok(rewrite(home,x))
  ctx('disable')
  assert.equal(run('enable').disabled,false)
  assert.equal(run('stats').disabled,false)
  assert.ok(archive(home,'one',Buffer.alloc(64000,97)))
})

test('a command wrapped before disable still emits its complete original output',
  {skip:process.platform==='win32'},t=>{
    const home=temp(t)
    const wrapped=rewrite(home,{session_id:'one',tool_name:'Bash',permission_mode:'bypassPermissions',
      tool_input:{command:'printf "%020000d" 0'}})
    context(home,'one',{action:'disable'})
    const out=spawnSync('/bin/sh',['-c',wrapped.updatedInput.command],{encoding:'utf8',env:{...process.env,SHELL:'/bin/sh'}})
    assert.equal(out.status,0,out.stderr)
    assert.equal(out.stdout,'0'.repeat(20000))
    assert.equal(state(home,'one').archived,undefined)
  })
