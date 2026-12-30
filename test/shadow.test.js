import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { CAP, locked, vault, stats, targetId } from '../src/shadow.js'
import { preview } from '../src/preview.js'
import { ingressPolicy, policy } from '../src/session-policy.js'
import { archive } from '../src/ingress.js'
import { temp } from '../scripts/helpers.js'

test('private pair, traversal, cross-session isolation and tampering', t=>{
  const home = temp(t)
  const v = vault(home,'one'), key = targetId('ingress')
  v.put(key,'abc')
  assert.equal(v.get(key).body.toString(),'abc')
  for (const bad of ['','../a','..','a/b','x\\y','aux','a:b','/tmp','a\0b']) assert.throws(()=>vault(home,bad))
  assert.throws(()=>v.get('ingress:../../config'))
  assert.throws(()=>vault(home,'two').get(key))
  const items = fs.readdirSync(v.dir)
  assert.equal(items.length,2)
  if (process.platform!=='win32') {
    assert.equal(fs.statSync(v.dir).mode & 0o777,0o700)
    for (const f of items) assert.equal(fs.statSync(join(v.dir,f)).mode & 0o777,0o600)
  }
  const path = join(v.dir,items.find(f=>f.endsWith('.txt')))
  fs.writeFileSync(path,'xyz')
  assert.throws(()=>v.get(key),/Integrity/)
  fs.unlinkSync(path)
  if (process.platform!=='win32') {
    fs.symlinkSync(join(v.dir,items.find(f=>f.endsWith('.json'))),path)
    assert.throws(()=>v.get(key),/Unsafe/)
    fs.symlinkSync(v.dir,join(v.dir,'..','fake'))
    assert.throws(()=>vault(home,'fake'))
  }
})
test('preflight includes metadata and evicts paired files in LRU order across sessions', t=>{
  const home = temp(t), a = vault(home,'a',2500), b = vault(home,'b',2500)
  assert.equal(CAP,268435456)
  const [x,y,z] = Array.from({length:3},()=>targetId('fold'))
  a.put(x,'a'.repeat(900))
  b.put(y,'b'.repeat(900))
  assert.throws(()=>a.put(z,'x'.repeat(2400)),/budget/)
  assert.equal(b.list().length,1)
  fs.utimesSync(join(b.dir,y.replace(':','-')+'.json'),1,1)
  a.get(x)
  a.put(z,'z'.repeat(900))
  assert.deepEqual(fs.readdirSync(b.dir),[])
  assert.equal(a.list().length,2)
  assert.ok(stats(home).vaultBytes<=2500)
})
test('concurrent writers serialize the full reservation',async t=>{
  const home=temp(t)
  const url=pathToFileURL(resolve('src/shadow.js')).href
  await Promise.all(Array.from({length:4},(_,i)=>new Promise((yes,no)=>{
    const p=spawn(process.execPath,['--input-type=module','-e',
      'import {vault,targetId} from '+JSON.stringify(url)+';vault(process.env.CODEX_HOME,"s'+i+'",1800).put(targetId("fold"),"x".repeat(1000))'],
      {env:{...process.env,CODEX_HOME:home},stdio:'inherit'})
    p.on('exit',code=>code?no(Error('writer failed')):yes())
  })))
  const s=stats(home)
  assert.equal(s.sessions.reduce((a,b)=>a+b.retained,0),1)
  assert.ok(s.vaultBytes<=1800)
})
test('cache costs, repeated recall and measured preview floor',()=>{
  const session = {window:200000,latest:100000}
  const base = ingressPolicy(session)
  for(let i=0;i<20;i++) policy(session).onOffloadOutcome(true)
  assert.ok(ingressPolicy(session).threshold>base.threshold)
  assert.equal(base.worth(1800,1200,1100),false)
  assert.equal(ingressPolicy({},true).threshold,8000)
  assert.equal(base.worth(40000,950,860),true)
})
test('diagnostics survive the omitted middle, short and binary results pass through',t=>{
  const home=temp(t)
  assert.equal(archive(home,'s',Buffer.from('ok')),undefined)
  assert.equal(archive(home,'s',Buffer.alloc(9000)),undefined)
  const text='FIRST\n'+'quiet\n'.repeat(5000)+'FAILED tests/test.py\nTypeError: sample\n    at f (a.js:5)\n@@ -4 +3 @@\nnot ok 5\n'+'log\n'.repeat(6000)+'END\n'
  const result=archive(home,'s',Buffer.from(text),{code:17,stderr:'stderr details'})
  for (const marker of ['FIRST','FAILED','TypeError','at f','@@ -4','not ok','END','exit code 17','stderr details','shadow:ingress:'])
    assert.ok(result.sample.includes(marker),marker)
  assert.equal(vault(home,'s').get(result.target).body.toString(),text)
  assert.match(preview('[{"ok":true}]','x',13),/JSON array/)
  assert.match(preview('{"a":1}\n{"a":2}','x',15),/NDJSON/)
})
test('empty locks stay busy until stale, even after an interrupted reap',t=>{
  const base=temp(t), lock=join(base,'.lock'), claim=lock+'.reap'
  fs.writeFileSync(lock,'')
  assert.throws(()=>locked(base,()=>assert.fail('fresh lock acquired')), /Vault busy/)
  assert.equal(fs.statSync(lock).size,0)

  const old=new Date(Date.now()-61_000)
  fs.utimesSync(lock,old,old)
  fs.writeFileSync(claim,'')
  fs.utimesSync(claim,old,old)
  assert.equal(locked(base,()=>'recovered'),'recovered')
  assert.equal(fs.existsSync(lock),false)
  assert.equal(fs.existsSync(claim),false)
})
test('dead lock recovery and interrupted staging cleanup',async t=>{
  const home=temp(t),v=vault(home,'a')
  const pid=await new Promise(resolve=>{
    const child=spawn(process.execPath,['-e','process.exit(0)'])
    const pid=child.pid
    child.once('exit',()=>resolve(pid))
  })
  const nonce='0db56000-f19d-417d-a132-890603e53f18'
  fs.writeFileSync(join(v.dir,'..','.lock'),pid+':'+nonce)
  fs.writeFileSync(join(v.dir,targetId('fold').replace(':','-')+'.txt.'+nonce+'.tmp'),'abandoned')
  v.put(targetId('fold'),'recovered')
  assert.equal(fs.readdirSync(v.dir).length,2)
})
test('production 256 MiB global reservation rotates without allocating a giant input',t=>{
  const home=temp(t), v=vault(home,'cap')
  const old=targetId('ingress'),path=join(v.dir,old.replace(':','-'))
  v.put(old,'old')
  fs.truncateSync(path+'.txt',CAP-512)
  v.put(targetId('compact'),'z'.repeat(1024))
  assert.equal(fs.existsSync(path+'.txt'),false)
  assert.equal(fs.existsSync(path+'.json'),false)
  assert.ok(stats(home).vaultBytes<CAP)
})
