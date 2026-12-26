import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {temp} from '../scripts/helpers.js'
import {events,bundle,manifest,fingerprint} from '../src/bundle.js'
import {safeReadOrTest,shellCommand,rewrite} from '../src/shell-runner.js'
import {handle} from '../src/index.js'

test('literal inspection, diagnostic pipelines and test commands keep approval boundaries',t=>{
  const home=temp(t)
  const wrap=command=>handle(home,{hook_event_name:'PreToolUse',session_id:'test',tool_name:'Bash',
    permission_mode:'default',tool_input:{command}}).hookSpecificOutput
  for (const command of ['cat file','head -n 10 file','tail -30 file','wc -l file','du -sh .','ls -la',
    "find . -name '*.js'", "jq '.items[]' data.json",'find . -type f','rg word src','grep -n word file','jq -r .field data.json',
    'git status','git diff','git show HEAD','git log --oneline','git grep x','git rev-parse HEAD','git ls-files',
    'cat file | head | tail -10 | wc -l','rg word src | grep entry | rg hello | jq .'])
    assert.match(wrap(command)?.updatedInput.command,/shell-runner\.js/,command)
  for (const command of ['npm test','pnpm test','yarn test','node --test','pytest -q','cargo test','cargo check','go test ./...'])
    assert.equal(wrap(command)?.permissionDecision,'ask',command)
  for (const command of ['find . -exec rm x','find . -delete','find . -fprint x','git diff --output=x',
    'git -c x=foo status','git show --ext-diff','git push','rg --pre cmd x .','grep x a | bash',
    'cat x | curl example.org','tail -F x','tail --follow file','tail -nf evil','npm run test',
    'npm test --script-shell=x','node --test --require y','cargo test --config=x','ls | wc &',
    'cat x > y','cat "x$(rm a)"','cat x || rm y','cat x; ls','cat x\nrm y','cat x | jq . > f',
    'cat x | tee file','git log --exec=x','head x | tail -f','cat x | head | bash','ls & curl x'])
    assert.equal(wrap(command),undefined,command)
})
test('Windows hook commands, quote-safe PowerShell execution and ACL-independent bundle generation',t=>{
  const home=join(temp(t),"a b's")
  const b=bundle(home,{platform:'darwin'})
  const bw=bundle(home,{platform:'win32'})
  assert.equal(JSON.parse(b.files.get(manifest)).hooks,'./hooks.json')
  const {hooks}=JSON.parse(b.files.get('hooks.json'))
  const escapedHome=home.replaceAll("'","''")
  for (const event of events) {
    const handler=hooks[event][0].hooks[0]
    assert.match(handler.commandWindows,/^& '/)
    assert.ok(handler.commandWindows.endsWith("'"+escapedHome+"'"))
    assert.ok(handler.commandWindows.includes("index.js'"))
    assert.match(handler.command,/'\\''/)
  }
  assert.equal(bw.content,fingerprint(bw.files,'\\'))
  assert.equal(b.content,fingerprint(b.files,'/'))
  assert.notEqual(bw.content,b.content)
  assert.notDeepEqual(bw.hashes,b.hashes)
  const raw='cat C:\\data\\file'
  const wrapped=rewrite(home,{session_id:'one',tool_name:'Bash',tool_input:{command:raw}}, {},true)
  assert.match(wrapped.updatedInput.command,/^& '/)
  assert.ok(wrapped.updatedInput.command.includes("a b''s"))
  assert.equal(safeReadOrTest('cat \\\\share\\path',undefined,true),undefined)
  const [exe,args]=shellCommand('Write-Output "ok"',true)
  assert.equal(exe,'powershell.exe')
  const decoded=Buffer.from(args.at(-1),'base64').toString('utf16le')
  assert.match(decoded,/^\$ProgressPreference = 'SilentlyContinue'\n/)
  assert.match(decoded,/Write-Output "ok"/)
  if (process.platform==='win32') {
    const run=spawnSync(exe,args,{encoding:'utf8'})
    assert.equal(run.status,0)
    assert.equal(run.stdout.trim(),'ok')
  }
})
