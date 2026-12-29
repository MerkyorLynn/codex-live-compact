import { test } from 'node:test'
import assert from 'node:assert/strict'
import { temp } from '../scripts/helpers.js'
import { context } from '../src/context.js'
import { state, targetId, vault } from '../src/shadow.js'
import { decide, feedback, observeRead, policy, userTurn } from '../src/session-policy.js'

test('read defaults to 120, caps at 400 and feeds each source once per user turn',t=>{
  const home=temp(t), v=vault(home,'s')
  const a=targetId('compact'), b=targetId('fold')
  v.put(a,'evidence\n'.repeat(500),{index:['overview']})
  v.put(b,'evidence')
  const ctx=(action,opts)=>context(home,'s',{action,...opts})
  const current=()=>state(home,'s')
  const misses=()=>current().policy?.est.archiveMisses ?? 0
  ctx('read',{target:'fold:index'})
  ctx('read',{target:a,index:true})
  ctx('read',{target:b,index:true})
  assert.deepEqual(ctx('find',{query:'absent'}).hits,[])
  assert.deepEqual(ctx('read',{target:a,offset:500}).lines,[])
  assert.throws(()=>ctx('read',{target:targetId('compact')}),/unavailable/)
  assert.equal(ctx('stats').recallHits,0)
  assert.equal(current().policy,undefined)
  const first=ctx('read',{target:a})
  assert.equal(first.lines.length,120)
  assert.equal(first.nextLine,121)
  assert.equal(misses(),1)
  assert.equal(ctx('read',{target:a+'#L121-L240'}).lines[0].line,121)
  const page=ctx('read',{target:a,limit:700})
  assert.equal(page.lines.length,400)
  assert.equal(page.nextLine,401)
  assert.equal(misses(),1)
  ctx('find',{query:'evidence',limit:400})
  ctx('find',{target:b,query:'evidence'})
  assert.equal(misses(),2)
  state(home,'s',s=>observeRead(s,'bash',{command:'cat '+a.replace(':','-')+'.txt'},false))
  assert.equal(misses(),2)
  state(home,'s',userTurn)
  ctx('read',{target:a})
  assert.equal(misses(),3)
})

test('feedback keeps the first 256 sources without re-admitting earlier pages',()=>{
  const s={}
  const keys=Array.from({length:300},()=>targetId('fold'))
  feedback(s,['fold:index',keys[0]+'#L1-L120',...keys])
  feedback(s,[keys[0]+'#L121-L240'])
  assert.equal(s.recalled.length,256)
  assert.equal(policy(s).est.archiveMisses,256)
  userTurn(s)
  feedback(s,[keys[0],keys[0]])
  assert.equal(policy(s).est.archiveMisses,257)
})

test('latest ages misses only after a quiet evaluated turn, preserving other presets',()=>{
  for (const preset of ['latest','vnext','paper-v1','experimental']) {
    const s={preset}
    const est=()=>policy(s).est
    est().doneCompactions=2
    decide(s,[])
    feedback(s,[targetId('compact')])
    const tau=est().tau
    userTurn(s)
    const experimental=preset==='experimental'
    assert.equal(est().archiveMisses,experimental?0.9:1)
    assert.equal(est().tau,tau)
    userTurn(s)
    assert.equal(est().archiveMisses,experimental?0.9**2:1)
    decide(s,[])
    userTurn(s)
    assert.equal(est().archiveMisses,experimental?0.9**3:preset==='paper-v1'?1:0.9)
    assert.equal(est().doneCompactions,experimental?2*0.9**3:2)
    if (preset==='paper-v1') assert.equal(est().tau,tau)
    else assert.ok(est().tau<tau && est().tau>est().baseTau)
  }
})

test('72,206-unit single line has independent match context and lossless sequential pages',t=>{
  const home=temp(t),target=targetId('ingress')
  const anchor='BASE_ANCHOR_LOCAL'
  const prefix='a'.repeat(23999)+'🙂'+'b'.repeat(44999)
  const text=(prefix+anchor).padEnd(72206,'z')
  vault(home,'s').put(target,text)
  const read=(column,query=anchor)=>context(home,'s',{action:'read',target,column,query})
  const page=read(0)
  assert.equal(page.nextLine,1)
  assert.equal(page.nextColumn,23999)
  assert.equal(page.lines[0].text,text.slice(0,23999))
  assert.equal(page.hit.line,1)
  assert.equal(page.hit.more,true)
  assert.equal(page.hit.matchColumn,prefix.length)
  assert.ok(page.hit.text.length<=1024)
  assert.equal(page.hit.text.slice(page.hit.matchColumn-page.hit.column).startsWith(anchor),true)
  assert.deepEqual(read(0,'/base_anchor_local/i').hit,page.hit)
  const [hit]=context(home,'s',{action:'find',query:anchor}).hits
  assert.equal(hit.column,prefix.length)
  assert.ok(hit.snippet.includes(anchor))
  let joined='',column=0
  do {
    const result=read(column)
    const part=result.lines[0].text
    assert.doesNotMatch(part,/[\uD800-\uDFFF]/u)
    joined+=part
    column=result.nextColumn
  } while(column!==undefined)
  assert.equal(joined,text)
  assert.ok(read(24000).lines[0].text.startsWith('🙂'))
  const stats=()=>context(home,'s',{action:'stats'}).recallHits
  const before=stats()
  for (const cursor of [text.length,text.length+1,Number.MAX_SAFE_INTEGER]) {
    const missing=read(cursor)
    assert.deepEqual(missing.lines,[])
    assert.equal(missing.hit,undefined)
  }
  assert.equal(stats(),before)
})
test('read and find keep complete surrogate pairs on both sides of snippets',t=>{
  const home=temp(t),target=targetId('fold')
  const text='a'+'🙂'.repeat(20000)+'MATCH'+'🙂'.repeat(1000)
  vault(home,'s').put(target,text)
  const opts={target,query:'ATCH'}
  const {hit}=context(home,'s',{...opts,action:'read'})
  const {hits}=context(home,'s',{...opts,action:'find'})
  for (const part of [hit.text,hits[0].snippet]) {
    assert.doesNotMatch(part,/[\uD800-\uDFFF]/u)
    assert.ok(part.includes('ATCH'))
  }
})
