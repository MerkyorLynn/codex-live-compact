import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { temp } from '../scripts/helpers.js'
import { targetedRead, rewrite, safeReadOrTest } from '../src/shell-runner.js'
import { archive } from '../src/ingress.js'
import { ingressPolicy, policy } from '../src/session-policy.js'
import { state, vault } from '../src/shadow.js'

test('only targeted reads qualify for protection, independently of shell approval',()=>{
  for (const cmd of ['cat src/a.js',"sed -n '20,100p' src/a.js",'nl -ba src/a.js','head -n 80 a',
    'tail -50 a','jq .items data.json',"awk '{print $1}' data",'grep needle a','rg foo src',
    "jq '.items[] | .name' data.json","rg 'one|two' src/a.js",
    'cat src/a.js | head -100','nl -ba a | sed -n 1,20p']) assert.equal(targetedRead(cmd),true,cmd)
  for (const cmd of ['npm test','cargo build','git diff','rg --files','rg word','grep foo',
    'sed -i s/a/b/ a','cat a && npm test','cat a | sh','cat $(pwd)','cat a > out',
    'cat a; echo next','npm test | tail -100','rg --pre=cmd foo src']) assert.equal(targetedRead(cmd),false,cmd)
  for (const cmd of ["sed -n '1,5p' a","awk '{print $1}' a",'nl -ba a'])
    assert.equal(safeReadOrTest(cmd),undefined)
})

test('clean reads keep 12 KiB below 65% and release the floor at the boundary',t=>{
  const home=temp(t), cap=12*1024, bytes=Buffer.alloc(cap,97)
  const read=(id,data=bytes)=>archive(home,id,data,{code:0,pureRead:true})
  state(home,'s',s=>{s.window=100000;s.latest=64999})
  assert.equal(read('s'),undefined)
  assert.ok(read('s',Buffer.alloc(cap+1,97)))
  state(home,'s',s=>{s.latest=65000})
  assert.ok(read('s'))
  assert.equal(archive(home,'failed',bytes,{code:1,pureRead:true}),undefined)
  assert.ok(archive(home,'log',bytes,{code:0}))
  assert.ok(archive(home,'mcp',bytes,{mcp:true}))
  fs.writeFileSync(join(home,'source'),bytes)
  const req={session_id:'s',tool_name:'Bash',tool_input:{command:'cat source'},cwd:home}
  for (const permission_mode of [undefined,'bypassPermissions']) {
    assert.equal(rewrite(home,{...req,permission_mode},{}),undefined)
    assert.ok(rewrite(home,{...req,permission_mode},state(home,'s')))
  }
})

test('real runner preserves targeted reads while large files and build-like output offload',
  {skip:process.platform==='win32'},t=>{
    const home=temp(t), input='abc\n'.repeat(3000)
    fs.writeFileSync(join(home,'source'),input)
    const run=cmd=>spawnSync(process.execPath,[resolve('src/shell-runner.js'),home,'s',cmd],
      {cwd:home,encoding:'utf8',env:{...process.env,SHELL:'/bin/sh'}})
    for (const cmd of ['cat source',"sed -n '1,3000p' source","awk '{print $1}' source",'grep abc source']) {
      const out=run(cmd)
      assert.equal(out.status,0,out.stderr)
      assert.equal(out.stdout,input)
    }
    assert.equal(vault(home,'s').list().length,0)
    assert.match(run('cat source; echo done').stdout,/shadow:ingress/)
    fs.appendFileSync(join(home,'source'),'a'.repeat(300))
    assert.match(run('cat source').stdout,/shadow:ingress/)
  })

test('latest anticipates the exact host pressure line only under prefix protection',t=>{
  const home=temp(t), proxy={pid:process.pid,guard:'auto'}
  for (const [id,extra,expected] of [
    ['native',{},true],['on',{proxy:{...proxy,guard:'on'}},true],
    ['signed',{proxy:{...proxy,protectedPrefix:true}},true],
    ['normal',{proxy},false],['off',{proxy:{...proxy,guard:'off',protectedPrefix:true}},false],
    ['paper',{preset:'paper-v1'},false],['experimental',{preset:'experimental'},false],
    ['braking',{brakingMargin:30000,latest:968000},true]
  ]) {
    state(home,id,s=>{
      Object.assign(s,{window:1000000,latest:982000,...extra})
      for(let i=0;i<20;i++) policy(s).onOffloadOutcome(true)
    })
    assert.equal(archive(home,id,Buffer.alloc(1999*4,97)),undefined,id)
    const result=archive(home,id,Buffer.alloc(2000*4,97))
    assert.equal(!!result,expected,id)
  }
  const s=state(home,'native')
  assert.equal(ingressPolicy(s).worth(2000,1100,1000),false)
  assert.equal(archive(home,'native',Buffer.alloc(2000*4,97),{code:1}),undefined)
  assert.equal(archive(home,'native',Buffer.alloc(2000*4)),undefined)
  fs.writeFileSync(join(home,'incoming'),Buffer.alloc(2000*4,97))
  assert.ok(rewrite(home,{cwd:home,session_id:'native',tool_name:'Bash',tool_input:{command:'cat incoming'}},s))
})
