import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { manage, doctor } from '../src/manager.js'
import { merge, strip } from '../src/config.js'
import { paths, bundle, fingerprint } from '../src/bundle.js'
import { temp } from '../scripts/helpers.js'

const fixture = `# preserve comments & literal text
model = "gpt-6.3-astra"
model_provider = "openai"
instructions = """
[hooks.state]
# this is part of a multiline value
"""

[marketplaces.existing]
source_type = "local"
source = "fixture-marketplace"
[plugins."demo@existing"]
enabled = true # keep
[hooks.state] # existing trust
"demo@existing:plugin.json#hooks[0]:stop:0:0" = { trusted_hash = "sha256:abc" }

[mcp_servers.example]
command = "node"
args = [
 "example.js",
]
[features]
hooks = true
`
test('round-trip LF, CRLF, no final newline, quoted tables, multi-section, multiline, empty',t=>{
  const home=temp(t), b=bundle(home)
  for (const original of [fixture,fixture.trimEnd(),fixture.replaceAll('\n','\r\n'),'# end','',
    '[hooks."state"]\nx = {}\n','[plugins."demo@market"]\nenabled=true\n']) {
    const after=merge(original,home,b)
    assert.equal(merge(after,home,b),after)
    assert.equal(strip(after),original)
    const eol = original.includes('\r\n') ? '\r\n' : '\n'
    assert.ok(after.split(eol).includes('source = '+JSON.stringify(paths(home).market)))
    if (eol === '\r\n') assert.doesNotMatch(after, /(?<!\r)\n/)
    assert.equal(after.split('trusted_content_hash = ').length-1,7)
  }
})
test('operator changes, ambiguous inline tables, edited blocks and unowned cache are preserved',t=>{
  const home=temp(t), b=bundle(home)
  assert.throws(()=>merge('plugins = {}',home,b))
  assert.throws(()=>merge('[marketplaces.live-compact]\nsource="other"',home,b))
  assert.throws(()=>merge('bad = """a',home,b))
  assert.throws(()=>strip(merge('',home,b).replace('enabled = true','enabled = false')))
  const dir=paths(home).cache
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(join(dir,'package.json'),'do not touch')
  assert.throws(()=>manage(home),/unowned/)
  assert.equal(fs.readFileSync(join(dir,'package.json'),'utf8'),'do not touch')
})
test('CLI dry run, idempotent install, exact trust fingerprint, doctor, uninstall and purge',t=>{
  const home=temp(t),config=join(home,'config.toml')
  fs.writeFileSync(config,fixture)
  const invoke=(...args)=>{
    const p=spawnSync(process.execPath,['bin/codex-live-compact.js',...args,'--codex-home',home,'--json'],
      {encoding:'utf8',env:{...process.env,CODEX_HOME:home}})
    assert.equal(p.status,0,p.stderr)
    return JSON.parse(p.stdout)
  }
  invoke('install','--dry-run')
  assert.deepEqual(fs.readdirSync(home),['config.toml'])
  const first=invoke('install')
  assert.equal(fs.readFileSync(first.backup,'utf8'),fixture)
  assert.equal(invoke('install').changed,false)
  const b=bundle(home)
  const disk=new Map([...b.files.keys()].map(k=>[k,fs.readFileSync(join(first.cache,k))]))
  assert.equal(fingerprint(disk),b.content)
  const checked=doctor(home)
  assert.equal(checked.checks.authPresent,false)
  for (const k of ['bundle','config','mcp','privateShadow']) assert.equal(checked.checks[k],true,k)
  assert.equal(invoke('stats').sessions.length,0)
  invoke('uninstall')
  assert.equal(fs.readFileSync(config,'utf8'),fixture)
  assert.ok(!fs.existsSync(first.cache))
  assert.ok(fs.existsSync(join(home,'live-compact','shadow')))
  invoke('uninstall','--purge-shadow')
  assert.ok(!fs.existsSync(join(home,'live-compact','shadow')))
  assert.equal(fs.existsSync(join(home,'auth.json')),false)
})
test('unexpected cache content invalidates doctor and cannot be auto-trusted',t=>{
  const home=temp(t),{cache}=manage(home)
  const extra=join(cache,'unreviewed')
  fs.writeFileSync(extra,'modified')
  assert.equal(doctor(home).checks.bundle,false)
  assert.throws(()=>manage(home),/Unexpected/)
  assert.ok(fs.existsSync(extra))
})
test('doctor isolates config failures and still evaluates bundle, shadow and mcp checks',t=>{
  const home=temp(t)
  manage(home)
  fs.writeFileSync(join(home,'config.toml'),'broken = """unterminated')
  const checked=doctor(home)
  assert.equal(checked.ok,false)
  assert.equal(checked.checks.config,false)
  assert.ok(checked.errors?.config)
  assert.equal(checked.checks.bundle,true)
  assert.equal(checked.checks.privateShadow,true)
  assert.equal(checked.checks.mcp,true)
})
