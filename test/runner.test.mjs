import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { temp } from '../scripts/helpers.js'
import { context } from '../src/context.js'
import { lifecycle } from '../src/diagnostics.js'

const posix = {skip:process.platform==='win32',timeout:12000}
const env = extra=>({...process.env,SHELL:'/bin/sh',...extra})
const args = (home,cmd)=>['src/shell-runner.js',home,'test',cmd]
const quote = s => "'"+s.replaceAll("'","'\\''")+"'"
function start(t,home,cmd,extra={}) {
  const p=spawn(process.execPath,args(home,cmd),{env:env(extra),stdio:['ignore','pipe','pipe']})
  const closed=once(p,'close')
  t.after(()=>{ if (p.exitCode===null && !p.signalCode) p.kill('SIGKILL') })
  return {p,closed}
}
async function waitFor(fn) {
  for(let n=0;n<250;n++) {
    if (fn()) return
    await sleep(20)
  }
  assert.fail('expected child milestone was not reached')
}
const childScript = script=>'exec '+quote(process.execPath)+' -e '+quote(script)
const noArchive = home=>{
  assert.equal(context(home,'test',{action:'stats'}).archivedOutputs,0)
  const info=lifecycle(home,'test')
  assert.equal(info.runnerStarted,true)
  assert.equal(info.archiveCommitted,false)
}

test('SIGTERM flushes before child exit and cancellation survives a zero exit',posix,async t=>{
  const home=temp(t),ready=join(home,'ready'),done=join(home,'done')
  const {p,closed}=start(t,home,childScript(`
    const fs=require('node:fs')
    process.on('SIGTERM',()=>{
      process.stderr.write('caught')
      const poll=setInterval(()=>{
        if (!fs.existsSync(${JSON.stringify(done)})) return
        clearInterval(poll)
        process.stdout.write('after')
      },10)
      clearInterval(hold)
    })
    const hold=setInterval(()=>{},100)
    process.stdout.write('x'.repeat(65536),()=>fs.writeFileSync(${JSON.stringify(ready)},''))
  `))
  let stdout='',stderr=''
  p.stdout.on('data',b=>{stdout+=b})
  p.stderr.on('data',b=>{stderr+=b})
  await waitFor(()=>fs.existsSync(ready))
  assert.equal(stdout,'')
  p.kill('SIGTERM')
  await waitFor(()=>stdout.length===65536 && stderr==='caught')
  assert.equal(p.exitCode,null)
  fs.writeFileSync(done,'')
  assert.deepEqual(await closed,[0,null])
  assert.equal(stdout,'x'.repeat(65536)+'after')
  noArchive(home)
})
test('1 MiB buffered stdout plus stderr drain through backpressure before SIGTERM is re-raised',posix,async t=>{
  const home=temp(t),ready=join(home,'ready')
  const data=Buffer.alloc(1024*1024)
  for(let i=0;i<data.length;i++) data[i]=i%251
  const file=join(home,'payload')
  fs.writeFileSync(file,data)
  const {p,closed}=start(t,home,childScript(`
    const fs=require('node:fs')
    const payload=fs.readFileSync(${JSON.stringify(file)})
    process.stdout.write(payload,()=>process.stderr.write(payload.subarray(0,262144),()=>{
      fs.writeFileSync(${JSON.stringify(ready)},'')
    }))
    setInterval(()=>{},500)
  `))
  p.stdout.pause()
  p.stderr.pause()
  await waitFor(()=>fs.existsSync(ready))
  p.kill('SIGTERM')
  await sleep(200)
  const out=[],err=[]
  p.stdout.on('data',b=>out.push(b)).resume()
  p.stderr.on('data',b=>err.push(b)).resume()
  assert.deepEqual(await closed,[null,'SIGTERM'])
  const bytes=Buffer.concat(out)
  t.diagnostic('stdout '+bytes.length+'/'+data.length+' bytes, stderr '+Buffer.concat(err).length+'/262144 bytes')
  assert.equal(bytes.length,data.length)
  assert.ok(bytes.equals(data))
  assert.ok(Buffer.concat(err).equals(data.subarray(0,262144)))
  noArchive(home)
})
test('signal delivered inside spawn is forwarded after the child is assigned',posix,t=>{
  const home=temp(t)
  const preload=`
    import cp from 'node:child_process'
    import {syncBuiltinESMExports} from 'node:module'
    const original=cp.spawn
    cp.spawn=(...args)=>{
      process.emit('SIGTERM')
      return original(...args)
    }
    syncBuiltinESMExports()
  `
  const p=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),
    ...args(home,'exec sleep 2')],{env:env(),timeout:4000})
  assert.equal(p.signal,'SIGTERM',p.stderr?.toString())
  noArchive(home)
})
test('stdin is inherited by default and IGNORE=1 supplies EOF immediately',posix,t=>{
  const home=temp(t)
  const run=extra=>spawnSync(process.execPath,args(home,'if read line; then echo "$line"; else echo EOF; fi'),
    {input:'from-parent\n',encoding:'utf8',env:env(extra),timeout:2000})
  assert.equal(run().stdout,'from-parent\n')
  assert.equal(run({CODEX_LIVE_COMPACT_STDIN_IGNORE:'1'}).stdout,'EOF\n')
})
test('delayed live streaming flushes the buffered prefix exactly once without L1 substitution',posix,async t=>{
  const home=temp(t),done=join(home,'continue')
  const {p,closed}=start(t,home,'printf "%070000d" 0; while [ ! -f '+quote(done)+' ]; do sleep 0.02; done; printf tail',
    {CODEX_LIVE_COMPACT_STREAM_AFTER_MS:'75'})
  let text=''
  p.stdout.on('data',b=>{text+=b})
  await waitFor(()=>text.length===70000)
  assert.equal(p.exitCode,null)
  fs.writeFileSync(done,'')
  assert.deepEqual(await closed,[0,null])
  assert.equal(text,'0'.repeat(70000)+'tail')
  noArchive(home)
})
test('close grace includes late descendant output and preserves exit status',posix,t=>{
  const home=temp(t)
  for (const extra of [{},{CODEX_LIVE_COMPACT_CLOSE_GRACE_MS:'950'}]) {
    const run=spawnSync(process.execPath,args(home,'(sleep 0.35; printf late; printf warning >&2) & printf first; exit 8'),
      {env:env(extra),encoding:'utf8',timeout:2500})
    assert.equal(run.status,8)
    assert.equal(run.stdout,'firstlate')
    assert.equal(run.stderr,'warning')
  }
})

test('a permanently blocked consumer cannot pin the child or pending OS writes forever',posix,async t=>{
  await Promise.all([false,true].map(async live=>{
    const home=temp(t)
    const {p}=start(t,home,'head -c 1048576 /dev/zero; exit 17',
      {CODEX_LIVE_COMPACT_STREAM_AFTER_MS:live?'0':''})
    p.stdout.pause()
    const exit=once(p,'exit')
    const timeout=setTimeout(()=>p.kill('SIGKILL'),9000)
    try {
      assert.deepEqual(await exit,[17,null])
      assert.equal(lifecycle(home,'test').lastSanitizedError.code,'ETIMEDOUT')
      noArchive(home)
    } finally { clearTimeout(timeout) }
  }))
})
