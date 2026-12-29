import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import cp, { spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { temp } from '../scripts/helpers.js'
import { context } from '../src/context.js'
import { handle } from '../src/index.js'
import { lifecycle, sanitizedError, version } from '../src/diagnostics.js'
import { manage, doctor } from '../src/manager.js'
import { stats, vault, targetId } from '../src/shadow.js'
import { checkAcl as nativeCheckAcl } from '../src/windows-acl.js'

const id='private-session-name'
const pre = {session_id:id,hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:'cat probe.txt'}}
const getStats={id:1,method:'tools/call',params:{name:'live_compact_context',_meta:{threadId:id},arguments:{action:'stats'}}}

// Run the real entry points with a simulated Windows ACL provider. Any
// unexpected subprocess, including a file ACL rewrite, trips the probe.
const preload = String.raw`
import cp from 'node:child_process'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname} from 'node:path'
import {syncBuiltinESMExports} from 'node:module'
Object.defineProperty(process,'platform',{value:'win32'})
const modes=process.env.TEST_ACL.split('+')
let mode=modes.shift()
if (modes.length) {
  // Change the provider only after the server has answered a whole request.
  const log=console.log
  console.log=(...args)=>{ log(...args); mode=modes.shift() }
}
const user='S-1-5-21-123-456-789-'+(mode==='localAdmin' ? '500' : '1001')
const denied=()=>{ throw Object.assign(Error(process.argv[2]+' '+user+' private-command'),{status:5}) }
const saved=new Set(), repaired=new Set()
let identified=false
process.on('exit',()=>{
  if ([...saved].some(file=>fs.existsSync(file))) throw Error('leaked ACL file')
})
cp.execFileSync=(path,args,opts)=>{
  if (opts.timeout!==15000 || opts.windowsHide!==true || opts.stdio!=='pipe') denied()
  if (path.endsWith('whoami.exe')) {
    if (identified || args.join(' ')!=='/user /fo csv /nh') denied()
    identified=true
    if (mode==='badSid') return '"host\\'+user+'","'+user+'-bad"\r\n'
    return '"host\\user","'+user+'"\r\n'
  }
  if (!identified || !path.endsWith('icacls.exe')) denied()
  const [target,operation,file]=args
  if (operation==='/restore') {
    process.stderr.write('restore ')
    saved.add(file)
    if (mode!=='ineffective') denied()
    return ''
  }
  if (operation!=='/save') {
    process.stderr.write('tighten ')
    if (mode!=='ineffective' && mode!=='repair') denied()
    if (args.length!==4 || operation!=='/inheritance:r' || args[2]!=='/grant:r' ||
        args[3]!=='*'+user+':(OI)(CI)F') denied()
    repaired.add(target)
    return ''
  }
  process.stderr.write('read ')
  if (args.length!==3 || dirname(file)!==tmpdir() || saved.has(file) ||
      !/^codex-acl-[a-f0-9-]{36}\.sddl$/.test(basename(file))) denied()
  saved.add(file)
  const allow='(A;OICI;FA;;;'+user+')(A;OICI;FA;;;SY)'
  const foreign='(A;OICI;FA;;;S-1-5-21-123-456-789-1002)'
  const sddl=({
    secure:'D:P(D;;WD;;;'+user+')'+allow,
    localAdmin:'D:PAI(A;OICI;FA;;;LA)(A;;FA;;;S-1-5-18)',
    utf8:'D:P(A;;0x1f01ff;;;'+user+')S:(AU;SA;FA;;;WD)',
    unprotected:'D:AI'+allow,
    inherited:'D:P'+allow+'(A;OICIID;FA;;;SY)',
    foreign:'D:P'+allow+foreign,
    ineffective:'D:P'+allow+foreign,
    repair:(repaired.has(target) ? 'D:P' : 'D:AI')+allow,
    invalid:'D:P'+allow+'(truncated'
  })[mode] ?? 'D:P'+allow
  const data='D:\\private\\'+basename(target)+'\r\n'+sddl+'\r\n'
  fs.writeFileSync(file,(mode==='secure' ? '\uFEFF' : '')+data,
    {encoding:mode==='utf8' ? 'utf8' : 'utf16le',flag:'wx'})
  if (mode==='unreadable') denied()
  return 'localized output'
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
if (process.platform==='win32') {
  const system32=join(process.env.SystemRoot || 'C:\\Windows','System32')
  for (const admin of [false,true]) {
    const initial=admin ? 'an explicit Administrators ACE' : 'default permissions'
    test('native icacls protects and rechecks a directory with '+initial,t=>{
      const home=temp(t), dir=join(home,'private directory')
      fs.mkdirSync(dir)
      if (admin) cp.execFileSync(join(system32,'icacls.exe'),[dir,'/grant','*S-1-5-32-544:F'],
        {windowsHide:true,timeout:15000})
      try {
        assert.deepEqual(nativeCheckAcl(dir,{created:true,write:true}),{inheritsFiles:true})
        assert.deepEqual(nativeCheckAcl(dir),{inheritsFiles:true})
      } catch (error) {
        const file=join(home,'failure.sddl')
        for (const [exe,...args] of [['whoami.exe','/user'],['icacls.exe',dir],['icacls.exe',dir,'/save',file]]) {
          const result=spawnSync(join(system32,exe),args,{encoding:'utf8',windowsHide:true,timeout:15000})
          console.error(exe,...args,result.status,result.stdout,result.stderr,result.error ?? '')
        }
        try {
          const bytes=fs.readFileSync(file)
          console.error('Saved SDDL',bytes.toString(bytes.includes(0) ? 'utf16le' : 'utf8'))
        } catch (err) { console.error('Unable to read saved SDDL',err) }
        throw error
      }
    })
  }
}

test('Windows replaces surviving Administrators ACEs once and verifies directory and file DACLs',async t=>{
  const {checkAcl,tighten}=await import('../src/windows-acl.js?restore')
  const home=temp(t), user='S-1-5-21-111-222-333-1001'
  const failure={code:'ESHADOWACL',message:'Shadow ACL unavailable'}
  const restores=new Set(), commands=[]
  let descriptor, replacement, payload
  const writes=t.mock.method(fs,'writeFileSync')
  t.mock.method(cp,'execFileSync',(path,args)=>{
    if (path.endsWith('whoami.exe')) return '"host\\user","'+user+'"\r\n'
    commands.push(args)
    const [,operation,file]=args
    if (operation==='/save') fs.writeFileSync(file,descriptor,{flag:'wx'})
    if (operation==='/restore') {
      payload=fs.readFileSync(file)
      if (!replacement) throw Error('restore denied')
      descriptor=replacement
    }
  })
  syncBuiltinESMExports()
  try {
    const roots=[parse(home).root]
    if (process.platform==='win32') roots.push('\\\\server\\share\\')
    for (const root of roots) {
      assert.throws(()=>checkAcl(root),failure)
      assert.throws(()=>checkAcl(root,{created:true,write:true}),failure)
      assert.throws(()=>tighten(root,false),failure)
    }
    assert.deepEqual(commands,[])
    for (const directory of [true,false]) {
      const target=join(home,directory ? 'private 目录' : 'new file.tmp')
      const apply=directory ? ()=>checkAcl(target,{created:true,write:true}) : ()=>tighten(target,false)
      const clean=directory ? 'D:P(A;OICI;FA;;;'+user+')' : 'D:P(A;;FA;;;'+user+')'
      const dirty=clean+'(A;;FA;;;'+(directory ? 'BA' : 'S-1-5-32-544')+')'
      for (const outcome of ['clean','denied','survives']) {
        commands.length=0
        descriptor=dirty
        replacement=outcome==='denied' ? null : outcome==='clean' ? clean : dirty
        payload=undefined
        if (outcome==='clean') assert.deepEqual(apply(),{inheritsFiles:directory})
        else assert.throws(apply,failure)
        assert.deepEqual(commands.map(args=>args[1]),outcome==='denied'
          ? ['/inheritance:r','/save','/restore'] : ['/inheritance:r','/save','/restore','/save'])
        assert.deepEqual(commands[0],[target,'/inheritance:r','/grant:r','*'+user+':'+(directory ? '(OI)(CI)F' : 'F')])
        const file=commands[2][2]
        assert.deepEqual(commands[2],[home,'/restore',file])
        assert.equal(dirname(file),tmpdir())
        assert.match(basename(file),/^codex-acl-restore-[a-f0-9-]{36}\.sddl$/)
        assert.ok(!restores.has(file))
        restores.add(file)
        assert.deepEqual(writes.mock.calls.find(c=>c.arguments[0]===file).arguments[2],{mode:0o600,flag:'wx'})
        assert.deepEqual(payload,Buffer.from('\uFEFF'+basename(target)+'\r\n'+clean+'\r\n','utf16le'))
        assert.ok(!fs.existsSync(file))
        for (const [path,op,saved] of commands) if (op==='/save') {
          assert.equal(path,target)
          assert.ok(!fs.existsSync(saved))
        }
      }
    }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

test('Windows accepts only protected, fully parsed DACLs and tracks file inheritance separately',async t=>{
  const home=temp(t), user='S-1-5-21-111-222-333-1001'
  const allow='(A;OICI;FA;;;'+user+')'
  let descriptor
  // Isolate the cached SID from native Windows tests in this process.
  const {checkAcl}=await import('../src/windows-acl.js?fixture')
  const exec=t.mock.method(cp,'execFileSync',(path,args)=>{
    if (path.endsWith('whoami.exe')) return '"host\\user","'+user+'"\r\n'
    assert.deepEqual(args.slice(0,2),[home,'/save'])
    fs.writeFileSync(args[2],descriptor,{flag:'wx'})
  })
  syncBuiltinESMExports()
  try {
    for (const [dacl,inheritsFiles] of [
      ['D:P(A;CI;FR;;;'+user+')(A;OI;FA;;;SY)',false],
      ['D:P(A;;FA;;;'+user+')(A;OIIO;FA;;;'+user+')',true],
      ['D:PAI(A;CIOI;FA;;;'+user+')',true],
      ...['WD','WO','WDWO','0x40000','0x00080000','0xc0000'].map(mask=>['D:P(D;;'+mask+';;;'+user+')'+allow,true])
    ]) {
      descriptor=dacl
      assert.deepEqual(checkAcl(home,{write:true}),{inheritsFiles},dacl)
    }
    const bad=[
      '', 'D:P', 'D:AI'+allow, 'D:P(A;;FA;;;SY)', 'D:P(A;OIIO;FA;;;'+user+')',
      'D:P'+allow+'junk', 'D:P'+allow+'\r\nD:P'+allow, 'D:P'+allow+'\n(A;;FA;;;WD)',
      'D:PP'+allow, 'D:PX'+allow, 'D:P(A;;0x0;;;'+user+')',
      ...['BA','BU','WD','LA','S-1-5-32-544','S-1-5-32-545','S-1-5-21-111-222-333-500']
        .map(sid=>'D:P'+allow+'(A;;FA;;;'+sid+')'),
      ...['FA','FR','FW','GA','GR','GW','RC','WDGR','0x1','0x2','0x40001','0x80000000','bad']
        .map(mask=>'D:P(D;;'+mask+';;;'+user+')'+allow),
      ...['(A;ID;FA;;;SY)','(A;NP;FA;;;SY)','(A;O;FA;;;SY)','(A;OIOI;FA;;;SY)',
        '(A;;FA;guid;;SY)','(A;;FA;;guid;SY)','(A;;FA;;SY)','(A;;FA;;;SY;extra)',
        '(A;;;;;SY)','(A;;bad;;;SY)','(D;;WD;;;BA)','(AU;;FA;;;SY)','(broken)',')(']
        .map(ace=>'D:P'+allow+ace)
    ]
    for (const dacl of bad) {
      descriptor=dacl
      assert.throws(()=>checkAcl(home),{code:'ESHADOWACL',message:'Shadow ACL unavailable'},dacl)
    }
    assert.equal(exec.mock.calls.filter(c=>c.arguments[0].endsWith('whoami.exe')).length,1)
    for (const {arguments:[,args]} of exec.mock.calls.slice(1)) {
      assert.equal(args[1],'/save')
      assert.ok(!fs.existsSync(args[2]))
    }
  } finally { exec.mock.restore(); syncBuiltinESMExports() }
})
test('Windows reads UTF-16LE with and without BOM and UTF-8, including LA and SYSTEM',t=>{
  const home=existing(t)
  for (const mode of ['secure','localAdmin','utf8']) {
    const {out,trace}=run(home,mode,'src/mcp-server.js',getStats)
    assert.ok(!out.result.isError,mode)
    assert.equal(JSON.parse(out.result.content[0].text).retained,0,mode)
    assert.equal(trace,'read read read ')
  }
  const bad=run(home,'badSid','src/mcp-server.js',getStats)
  assert.equal(bad.out.result.content[0].text,'acl / ESHADOWACL')
  assert.equal(bad.trace,'')
})
test('persistent MCP rechecks Windows ACLs between requests on unchanged directories',t=>{
  const home=existing(t)
  for (const mode of ['unreadable','inherited','foreign','unprotected']) {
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
  for (const mode of ['foreign','unprotected','inherited','unreadable','invalid','ineffective']) {
    const home=existing(t)
    const read=run(home,mode,'src/mcp-server.js',getStats)
    assert.equal(read.out.result.isError,true)
    assert.equal(read.out.result.content[0].text,'acl / ESHADOWACL')
    assert.equal(read.trace,'read ')
    assert.ok(!fs.existsSync(join(home,'.live-compact-diagnostics.json')))
    const hook=run(home,mode,'src/index.js',{...pre,cwd:home})
    assert.ok(hook.out.systemMessage)
    assert.equal(hook.trace,mode==='unreadable' ? 'read ':
      mode==='ineffective' ? 'read tighten read restore read ' : 'read tighten ')
    assert.deepEqual(fs.readdirSync(join(home,'live-compact','state')),[])
    const row=lifecycle(home,id)
    assert.equal(row.pluginVersion,version)
    assert.deepEqual(row.lastSanitizedError,{stage:'hook',category:'acl',code:'ESHADOWACL'})
    const outputs=fs.readFileSync(join(home,'.live-compact-diagnostics.json'),'utf8')+JSON.stringify(hook.out)
    for (const secret of [home,id,'S-1-','private-command','probe.txt','cat ']) assert.ok(!outputs.includes(secret))
  }
})
test('new and unprotected Windows directories require a verified tightening',t=>{
  const home=temp(t)
  const result=run(home,'repair','src/index.js',{...pre,cwd:home})
  assert.deepEqual(result.out,{})
  assert.equal(result.trace,'tighten read tighten read ')
  const repair=run(existing(t),'repair','src/index.js',pre)
  assert.deepEqual(repair.out,{})
  assert.equal(repair.trace,'read tighten read read tighten read ')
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
  // PreToolUse secures state, but read-only stats also checks shadow.
  if (process.platform==='win32') nativeCheckAcl(join(home,'live-compact','shadow'),{write:true})
  const file=join(home,'.live-compact-diagnostics.json')
  handle(home,{...pre,cwd:home})
  const [row]=JSON.parse(fs.readFileSync(file))
  const secret='private-command'
  const dirty=Buffer.from(JSON.stringify([{...row,lastObservedEvent:secret,lastObservedAt:home,extra:secret,
    lastSanitizedError:{category:secret,stage:id,code:home}}]))
  fs.writeFileSync(file,dirty)
  const info=lifecycle(home,id)
  assert.equal(info.lastObservedEvent,null)
  assert.equal(info.lastObservedAt,null)
  assert.deepEqual(info.lastSanitizedError,{category:'runtime',stage:'unknown',code:'EUNKNOWN'})
  assert.ok(!JSON.stringify(info).includes(secret))
  handle(home,{...pre,cwd:home,review_only:true})
  assert.deepEqual(fs.readFileSync(file),dirty)
  context(home,id,{action:'stats'})
  assert.deepEqual(fs.readFileSync(file),dirty)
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
