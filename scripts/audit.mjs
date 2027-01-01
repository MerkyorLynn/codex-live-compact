import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { version } from '../src/bundle.js'

const npm = process.env.npm_execpath
const args = ['pack','--dry-run','--json']
if (npm) args.unshift(npm)
const [pack] = JSON.parse(execFileSync(npm ? process.execPath : 'npm',args,{
  encoding:'utf8',shell:!npm && process.platform==='win32'
}))
const pkg = JSON.parse(readFileSync('package.json','utf8'))
assert.deepEqual(Object.keys(pkg.dependencies || {}),[])
assert.deepEqual(Object.keys(pkg.optionalDependencies || {}),[])
assert.equal(pack.version,pkg.version)
assert.equal(pack.version,version)
assert.equal(execFileSync(process.execPath,['bin/codex-live-compact.js','--version'],{encoding:'utf8'}).trim(),version)
const init = execFileSync(process.execPath,['src/mcp-server.js'],{
  input:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize'})+'\n',encoding:'utf8'
})
assert.equal(JSON.parse(init).result.serverInfo.version,version)
assert.equal(pack.version,JSON.parse(readFileSync('plugins/live-compact/.codex-plugin/plugin.json','utf8')).version)
const files = new Set(pack.files.map(f=>f.path.replaceAll("\\","/")))
for (const name of ['.agents/plugins/marketplace.json','plugins/live-compact/.codex-plugin/plugin.json',
  'plugins/live-compact/.mcp.json','bin/codex-live-compact.js','src/mcp-server.js','src/proxy.js','src/projection.js',
  'src/penro-policy.js','src/penro-estimators.js','src/telemetry.js','LICENSE','LICENSE-PENRO',
  'CHANGELOG.md','README.md','README.en.md','NOTICE']) assert.ok(files.has(name),name)
for (const path of files) assert.match(path,/^(bin\/|src\/|plugins\/|\.agents\/plugins\/marketplace\.json$|CHANGELOG\.md$|README(\.en)?\.md$|package\.json$|LICENSE(-PENRO)?$|NOTICE$)/)
// Construct restricted strings at runtime so this file is checked like any other.
const restricted = String.fromCharCode(100,115,104)
const restrictedNames = [
  new RegExp('\\b'+restricted+'\\b|'+restricted+'-live-compact','i'),
  new RegExp(['Tranquillitatis','Lab'].join('-'),'i')
]
const banned = [
  ...restrictedNames,
  new RegExp(String.fromCharCode(47,85,115,101,114,115,47),'i'),
  new RegExp(String.fromCodePoint(0x56e2,0x961f)),
  /\b(?:(?:10|127(?!\.0\.0\.1\b))\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}\b/,
  /(?:^|[^\w:])(?:f[cd][\da-f]{2}:|fe[89ab][\da-f]:|::[1]\b)/im,
  /\b(?:local[h]ost|[\w.-]+\.(?:lan|internal|local|corp|home|localdomain))\b/i,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  /\b(?:sk-|gh[pousr]_|github_pat_|npm_|hf_|xox[baprs]-)[\w-]{16,}/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bBearer\s+[a-z0-9._~+/-]{12,}/i,
  /https?:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /["']?(?:access_token|refresh_token|id_token|api[_-]?key|openai_api_key|_authToken|password|client_secret|token)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}/i
]
const charts = new Map([
  ['overview','5cec94fee6978a25aead4ca67bf77a3ea9cdbca9b21745e00cd8191923aac814'],
  ['backend','bc3d7bf1c3b6e85c5cb80603dabcb0358ecbcbd2ff945b9cfaac5214e2023ada'],
  ['frontend','cbdd84f329f36f3f8e7ffdbf34a937559fdc86e614a3832555c60e09f29bc597']
].map(([name,hash])=>[join('docs','benchmark','charts','benchmark-codex-gpt63astra-'+name+'.png'),hash]).concat([
  [join('docs','penro-v120-parity-matrix.png'),'af288924abdc5ae45de8b713eaf1cd6b26e1ccf30496e0682861f64b6d055f04'],
  [join('docs','benchmark','charts','benchmark-codex-v020-fe-be.png'),'5f54d030fbaddb8ce51e44f316a4f6bbe5548478e46c9826d3ee78d8ed78a1b0'],
  [join('docs','benchmark','charts','benchmark-codex-v020-paper-swe-longds.png'),'a8dff1665f3ece7be0f63d794c95b54d6650c110a5f9eaf6f7f48c40fbf06b46'],
  [join('docs','benchmark','charts','benchmark-codex-v020-paper-1m.png'),'7dbfc40cb59c577eeb96467166fbf529df64c8e935846170dd8428233963822b'],
  [join('docs','benchmark','charts','benchmark-codex-v030-astra-275k.png'),'9eb0cd418a0efddf126e15983cb0e69661456102926a78174c5b36cd1572266c']
]))
for (const [path,hash,embed=']('+path+')'] of [
  ['docs/penro-v121-parity-matrix.png','ccb6a82018fda085506fff97c0cd5e268fbc143cbef01433431f904d2284ae46','<img src="docs/penro-v121-parity-matrix.png"'],
  ['docs/benchmark/charts/benchmark-codex-v032-astra-275k.png','afb2ca653f6721aa904c5e24fb1c540218dd486b79056773a40dfba515d7e495'],
  ['docs/benchmark/charts/benchmark-codex-v021-fe-be.png','dd25851b731da384b3cd967e22af42168b2283310f60d6ff1f5baafb9538515c'],
  ['docs/benchmark/charts/benchmark-codex-v021-paper-swe-longds.png','970877fd83ed08f5d7f8d5911528adfdaf285c3e6ebbef66ed27b67135978470'],
  ['docs/benchmark/charts/benchmark-codex-v022-paper-275k.png','e94fd745bf795f6c84ae52cb7017526aacd6d07222df11c5acfd13319257462a']
]) {
  charts.set(join(path),hash)
  for (const doc of ['README.md','README.en.md'])
    assert.equal(readFileSync(doc,'utf8').split(embed).length,2,doc+' chart '+path)
}
const decoder = new TextDecoder('utf-8',{fatal:true})
function check(text,path,rules=banned) {
  for (const [index,rule] of rules.entries())
    assert.ok(!rule.test(text),'Restricted content in '+path+' (rule '+index+')')
}
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (dir==='.' && entry==='.git') continue
    const path = join(dir,entry)
    check(path,path)
    const stat = lstatSync(path)
    if (stat.isDirectory()) { walk(path); continue }
    assert.ok(stat.isFile(),path)
    assert.doesNotMatch(entry,/^(?:auth\.json|\.env(?:\..*)?|\.npmrc|config\.toml)$|\.(?:pem|key|tgz|log)$/i)
    const bytes = readFileSync(path)
    if (charts.has(path)) {
      check(bytes.toString('latin1'),path,restrictedNames)
      assert.ok(bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),path)
      assert.equal(createHash('sha256').update(bytes).digest('hex'),charts.get(path),path)
      charts.delete(path)
      continue
    }
    assert.ok(!/\.png$/i.test(entry) && !bytes.includes(0),path)
    check(decoder.decode(bytes),path)
  }
}
walk('.')
assert.equal(charts.size,0,'Missing verified chart')
console.log(JSON.stringify({id:pack.id,entryCount:pack.entryCount,size:pack.size,unpackedSize:pack.unpackedSize,integrity:pack.integrity}))
