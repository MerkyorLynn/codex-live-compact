import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { temp } from '../scripts/helpers.js'
import { context } from '../src/context.js'
import { handle } from '../src/index.js'
import { lifecycle, sanitizedError, version } from '../src/diagnostics.js'
import { manage, doctor } from '../src/manager.js'
import { stats, vault, targetId } from '../src/shadow.js'

const id='private-session-name'
const pre = {session_id:id,hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:'cat probe.txt'}}
const getStats={id:1,method:'tools/call',params:{name:'live_compact_context',_meta:{threadId:id},arguments:{action:'stats'}}}

// Run the real entry points with a simulated Windows ACL provider. Any
// unexpected subprocess, including a file ACL rewrite, trips the probe.
const preload = `
import cp from 'node:child_process'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
Object.defineProperty(process,'platform',{value:'win32'})
const modes=process.env.TEST_ACL.split('+')
let mode=modes.shift()
if (modes.length) {
  // Change the provider only after the server has answered a whole request.
  const log=console.log
  console.log=(...args)=>{ log(...args); mode=modes.shift() }
}
const user='S-1-5-21-1234'
const denied=()=>{ throw Object.assign(Error(process.argv[2]+' '+user+' private-command'),{status:5}) }
cp.execFileSync=(path,args,opts)=>{
  if (path.endsWith('whoami.exe')) return user
  if (opts.timeout!==15000) denied()
  if (path.endsWith('icacls.exe')) {
    process.stderr.write('tighten ')
    if (mode!=='ineffective' && mode!=='repair') denied()
    return ''
  }
  if (!path.endsWith('powershell.exe') || !opts.env.LC_ACL_PATH) denied()
  const script=Buffer.from(args.at(-1),'base64').toString('utf16le')
  if (!script.includes('GetAccessControl') || script.includes('SetAccessControl')) denied()
  if (!script.includes('IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)')) denied()
  process.stderr.write('read ')
  if (mode==='unreadable') denied()
  if (mode==='invalid') return user+' invalid response'
  const rules=[{sid:user,type:'AccessAllowed',flags:3},{sid:'S-1-5-18',type:'AccessAllowed',flags:3}]
  if (mode==='secure') rules.unshift({sid:user,type:'AccessDenied',flags:0})
  if (mode==='foreign' || mode==='ineffective') rules.push({sid:'S-1-1-0',type:'AccessAllowed',flags:3})
  const [owner,admin]=({
    owner:['S-1-1-0',false],
    system:['S-1-5-18',false],
    elevated:['S-1-5-32-544',true],
    nonadmin:['S-1-5-32-544',false],
    missingAdmin:['S-1-5-32-544'],
    invalidAdmin:['S-1-5-32-544','true'],
    foreignUser:['S-1-5-21-5678',true]
  })[mode] ?? [user,false]
  return JSON.stringify({user,owner,admin,rules,protected:mode!=='inherited'})
}
if (mode==='subprocess') fs.readdirSync=denied
syncBuiltinESMExports()
`
function run(home,mode,script,input) {
  const messages=Array.isArray(input) ? input : [input]
  const proc=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),script,home],
    {input:messages.map(m=>JSON.stringify(m)+'\n').join(''),encoding:'utf8',env:{...process.env,TEST_ACL:mode}})
  assert.equal(proc.status,0,proc.stderr)
  assert.doesNotMatch(proc.stderr,/S-1-|private-command/)
  const replies=proc.stdout.trim().split('\n').map(line=>JSON.parse(line))
  assert.equal(replies.length,messages.length)
  return {out:Array.isArray(input) ? replies : replies[0],trace:proc.stderr}
}
function existing(t) {
  const home=temp(t)
  fs.writeFileSync(join(home,'probe.txt'),'p'.repeat(65536))
  for (const dir of ['state','shadow']) fs.mkdirSync(join(home,'live-compact',dir),{recursive:true,mode:0o700})
  return home
}
test('Windows accepts SYSTEM ownership and requires elevation for Administrators ownership',t=>{
  const home=existing(t)
  for (const mode of ['elevated','system']) {
    const {out,trace}=run(home,mode,'src/mcp-server.js',getStats)
    assert.ok(!out.result.isError,mode)
    assert.equal(JSON.parse(out.result.content[0].text).retained,0,mode)
    assert.equal(trace,'read read read ')
  }
  for (const mode of ['nonadmin','missingAdmin','invalidAdmin','foreignUser']) {
    const {out,trace}=run(home,mode,'src/mcp-server.js',getStats)
    assert.equal(out.result.isError,true,mode)
    assert.equal(out.result.content[0].text,'acl / ESHADOWACL')
    assert.equal(trace,'read ')
  }
})
test('persistent MCP rechecks Windows ACLs between requests on unchanged directories',t=>{
  const home=existing(t)
  for (const mode of ['unreadable','inherited','foreign','owner']) {
    const {out:[first,second,third],trace}=run(home,'secure+'+mode+'+secure','src/mcp-server.js',
      [getStats,{...getStats,id:2},{...getStats,id:3}])
    assert.equal(JSON.parse(first.result.content[0].text).retained,0)
    assert.equal(second.id,2)
    assert.equal(second.result.isError,true,mode)
    assert.equal(second.result.content[0].text,'acl / ESHADOWACL')
    assert.equal(JSON.parse(third.result.content[0].text).retained,0)
    assert.equal(trace,'read read read read read read read ')
  }
})
test('host PreToolUse stats skips all ACL and disk writes on a fresh Windows home with denied WRITE_DAC',t=>{
  for (const tool_name of ['live_compact_context','mcp__live_compact__live_compact_context']) {
    const home=temp(t)
    const {out,trace}=run(home,'secure','src/index.js',{...pre,tool_name,tool_input:{action:'stats'}})
    assert.deepEqual(out,{})
    assert.equal(trace,'')
    assert.deepEqual(fs.readdirSync(home),[])
  }
})
test('stats PreToolUse never probes the session, diagnostics or rollout',t=>{
  const home=existing(t)
  const probes=['lstatSync','statSync','realpathSync','openSync','existsSync','readFileSync','mkdirSync','writeFileSync']
  const calls=probes.map(name=>t.mock.method(fs,name))
  try {
    assert.deepEqual(handle(home,{...pre,tool_name:'live_compact_context',tool_input:{action:'stats'},
      transcript_path:join(home,'sessions','rollout-test.jsonl'),token_usage:{input_tokens:127000}}),{})
    for (const [i,call] of calls.entries()) assert.equal(call.mock.callCount(),0,probes[i])
  } finally { t.mock.restoreAll() }
})
test('private Windows directories with denied WRITE_DAC support hooks and read-only MCP stats',t=>{
  const home=existing(t)
  const before=run(home,'secure','src/mcp-server.js',getStats)
  assert.equal(before.trace,'read read read ')
  assert.equal(JSON.parse(before.out.result.content[0].text).archivedOutputs,0)
  // A simulated Windows host on POSIX has no drive-letter cwd. Exercise
  // foreground approval here, and test literal file probes independently.
  const hook=run(home,'secure','src/index.js',{...pre,cwd:home,
    permission_mode:'bypassPermissions',tool_input:{command:'npm test'}})
  assert.equal(hook.out.hookSpecificOutput.permissionDecision,'allow')
  assert.equal(hook.trace,'read read ')
  const post=run(home,'secure','src/index.js',{session_id:id,hook_event_name:'PostModelRequest',
    token_usage:{input_tokens:1024,output_tokens:100}})
  assert.deepEqual(post.out,{})
  assert.equal(post.trace,'read read ')
  const read=run(home,'secure','src/mcp-server.js',getStats)
  const info=JSON.parse(read.out.result.content[0].text)
  assert.equal(read.trace,'read read read ')
  assert.equal(info.usage.input_tokens,1024)
  assert.equal(info.lifecycle.lastObservedEvent,'PostModelRequest')
  assert.equal(info.lifecycle.rewriteReturned,true)
})
test('untrusted or unreadable ACLs fail closed and leave a sanitized independent diagnostic',t=>{
  for (const mode of ['foreign','owner','inherited','unreadable','invalid','ineffective']) {
    const home=existing(t)
    const read=run(home,mode,'src/mcp-server.js',getStats)
    assert.equal(read.out.result.isError,true)
    assert.equal(read.out.result.content[0].text,'acl / ESHADOWACL')
    assert.equal(read.trace,'read ')
    assert.ok(!fs.existsSync(join(home,'.live-compact-diagnostics.json')))
    const hook=run(home,mode,'src/index.js',{...pre,cwd:home})
    assert.ok(hook.out.systemMessage)
    assert.equal(hook.trace,['unreadable','invalid'].includes(mode)?'read ':
      mode==='ineffective' ? 'read tighten read ' : 'read tighten ')
    assert.deepEqual(fs.readdirSync(join(home,'live-compact','state')),[])
    const row=lifecycle(home,id)
    assert.equal(row.pluginVersion,version)
    assert.deepEqual(row.lastSanitizedError,{stage:'hook',category:'acl',code:'ESHADOWACL'})
    const outputs=fs.readFileSync(join(home,'.live-compact-diagnostics.json'),'utf8')+JSON.stringify(hook.out)
    for (const secret of [home,id,'S-1-','private-command','probe.txt','cat ']) assert.ok(!outputs.includes(secret))
  }
})
test('new Windows directories require a verified tightening',t=>{
  const home=temp(t)
  const result=run(home,'repair','src/index.js',{...pre,cwd:home})
  assert.deepEqual(result.out,{})
  assert.equal(result.trace,'tighten read tighten read ')
  const denied=run(temp(t),'secure','src/index.js',pre)
  assert.equal(denied.trace,'tighten ')
  assert.ok(denied.out.systemMessage)
})
test('status-only subprocess failures and untrusted error codes never reach MCP clients',t=>{
  const home=existing(t)
  fs.mkdirSync(join(home,'live-compact','shadow',id))
  const result=run(home,'subprocess','src/mcp-server.js',getStats)
  assert.equal(result.out.result.content[0].text,'subprocess / ESUBPROCESS')
  assert.deepEqual(sanitizedError({code:home,message:id},id),{stage:'unknown',category:'runtime',code:'EUNKNOWN'})
})
test('stats on absent and live vaults never create, chmod, lock, or reap files',t=>{
  const home=temp(t)
  assert.equal(context(home,id,{action:'stats'}).retained,0)
  assert.deepEqual(stats(home).sessions,[])
  assert.deepEqual(fs.readdirSync(home),[])
  const v=vault(home,id)
  const tmp=join(v.dir,targetId('fold').replace(':','-')+'.txt.0db56000-f19d-417d-a132-890603e53f18.tmp')
  fs.writeFileSync(tmp,'in progress')
  for (const name of ['mkdirSync','chmodSync','writeFileSync','unlinkSync','renameSync','rmSync']) {
    t.mock.method(fs,name,()=>assert.fail(name))
  }
  try {
    assert.equal(context(home,id,{action:'stats'}).retained,0)
    assert.equal(stats(home).vaultBytes,0)
    assert.equal(fs.readFileSync(tmp,'utf8'),'in progress')
  } finally { t.mock.restoreAll() }
})
test('doctor distinguishes a working installation from observed dispatch and ignores reviews',t=>{
  const home=temp(t)
  manage(home)
  const check=()=>doctor(home)
  const initial=check()
  assert.deepEqual(initial.host,{installed:'verified',hooksRegistered:'verified',mcpConnected:'verified',lastObservedDispatch:'unverified'})
  for (const event of ['PreToolUse','PostModelRequest','PostToolUse'])
    handle(home,{...pre,hook_event_name:event,review_only:true})
  assert.equal(lifecycle(home).lastObservedEvent,null)
  handle(home,{...pre,cwd:home})
  const next=check()
  assert.equal(next.host.lastObservedDispatch,'verified')
  assert.equal(next.lifecycle.lastObservedEvent,'PreToolUse')
  assert.equal(next.lifecycle.runnerStarted,false)
  assert.equal(next.lifecycle.archiveCommitted,false)
  assert.ok(!JSON.stringify(next.lifecycle).includes(id))
})

test('diagnostic readback drops foreign fields, reviews stay byte-identical, purge removes the fallback',t=>{
  const home=existing(t)
  const file=join(home,'.live-compact-diagnostics.json')
  handle(home,{...pre,cwd:home})
  const [row]=JSON.parse(fs.readFileSync(file))
  const secret='private-command'
  const dirty=JSON.stringify([{...row,lastObservedEvent:secret,lastObservedAt:home,extra:secret,
    lastSanitizedError:{category:secret,stage:id,code:home}}])
  fs.writeFileSync(file,dirty)
  const info=lifecycle(home,id)
  assert.equal(info.lastObservedEvent,null)
  assert.equal(info.lastObservedAt,null)
  assert.deepEqual(info.lastSanitizedError,{category:'runtime',stage:'unknown',code:'EUNKNOWN'})
  assert.ok(!JSON.stringify(info).includes(secret))
  handle(home,{...pre,cwd:home,review_only:true})
  context(home,id,{action:'stats'})
  assert.equal(fs.readFileSync(file,'utf8'),dirty)
  manage(home,{remove:true,purge:true})
  assert.ok(!fs.existsSync(file))
})
test('Windows doctor inspects the DACL and reports hook failure without vault access',t=>{
  const home=existing(t)
  run(home,'unreadable','src/index.js',{...pre,cwd:home})
  const p=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),
    'bin/codex-live-compact.js','doctor','--json','--codex-home',home],{
    encoding:'utf8',env:{...process.env,CODEX_BIN:process.execPath,TEST_ACL:'foreign'}})
  assert.equal(p.status,1)
  assert.equal(p.stderr,'read ')
  const info=JSON.parse(p.stdout)
  assert.equal(info.checks.privateShadow,false)
  assert.equal(info.errors.privateShadow.code,'ESHADOWACL')
  assert.equal(info.lifecycle.lastSanitizedError.stage,'hook')
  assert.equal(info.host.installed,'unverified')
  assert.equal(info.host.mcpConnected,'unknown')
  assert.equal(info.host.hooksRegistered,'unknown')
  for (const secret of [id,home,'S-1-','private-command']) assert.ok(!p.stdout.includes(secret))
})

test('session stats inspect only the requested directory and CLI errors have no raw ACL data',t=>{
  const home=existing(t)
  const base=join(home,'live-compact','shadow')
  for (const name of [id,'unrelated']) fs.mkdirSync(join(base,name))
  const stats=run(home,'secure','src/mcp-server.js',getStats)
  assert.equal(stats.trace,'read read read read ')
  const cli=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),
    'bin/codex-live-compact.js','stats','--session',id,'--codex-home',home,'--json'],{
    encoding:'utf8',env:{...process.env,TEST_ACL:'unreadable'}})
  assert.equal(cli.status,1)
  assert.equal(cli.stdout,'')
  assert.equal(cli.stderr,'read {"error":"acl / ESHADOWACL"}\n')
})
