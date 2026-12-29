import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {writeFileSync,mkdirSync,truncateSync} from 'node:fs'
import {join} from 'node:path'
import {temp} from '../scripts/helpers.js'
import {events,bundle,manifest,fingerprint} from '../src/bundle.js'
import {safeReadOrTest,shellCommand,rewrite} from '../src/shell-runner.js'
import {handle} from '../src/index.js'
import {CAP} from '../src/shadow.js'

test('POSIX literal inspection and diagnostic pipelines keep approval boundaries',t=>{
  const home=temp(t)
  writeFileSync(join(home,'file'),'a'.repeat(65536))
  const wrap=command=>rewrite(home,{cwd:home,session_id:'test',tool_name:'Bash',
    permission_mode:'default',tool_input:{command}}, {}, false)
  for (const command of ['cat file','head -n 10 file','tail -30 file','wc -l file','du -sh .','ls -la',
    "find . -name '*.js'", "jq '.items[]' data.json",'find . -type f','rg word src','grep -n word file','jq -r .field data.json',
    'cat file | head | tail -10 | wc -l','rg word src | grep entry | rg hello | jq .'])
    assert.match(wrap(command)?.updatedInput.command,/shell-runner\.js/,command)
  for (const command of ['find . -exec rm x','find . -delete','find . -fprint x','git diff --output=x',
    'git -c x=foo status','git show --ext-diff','git push','rg --pre cmd x .','grep x a | bash',
    'cat x | curl example.org','tail -F x','tail --follow file','tail -nf evil','npm run test',
    'npm test --script-shell=x','node --test --require y','cargo test --config=x','ls | wc &',
    'cat x > y','cat "x$(rm a)"','cat x || rm y','cat x; ls','cat x\nrm y','cat x | jq . > f',
    'cat x | tee file','git log --exec=x','head x | tail -f','cat x | head | bash','ls & curl x'])
    assert.equal(wrap(command),undefined,command)
})
test('Git and project scripts stay native unless bypassPermissions is explicit',t=>{
  const home=temp(t)
  for (const command of ['git status','git diff','git show HEAD','git log --oneline','git grep x','git rev-parse HEAD','git ls-files',
    'npm test','pnpm test','yarn test','node --test','pytest','pytest -q','cargo test','cargo check','go test ./...']) {
    const x={hook_event_name:'PreToolUse',session_id:'test',tool_name:'Bash',tool_input:{command}}
    assert.deepEqual(handle(home,x),{},command)
    for (const win of [true,false]) {
      for (const permission_mode of [undefined,'default','acceptEdits','dontAsk','plan','bypasspermissions'])
        assert.equal(rewrite(home,{...x,permission_mode},{},win),undefined,command)
      assert.equal(rewrite(home,{...x,permission_mode:'bypassPermissions'},{},win).permissionDecision,'allow')
    }
  }
})
test('Issue #3 Windows Work Mode rewrites the exact 1024-line probe and only literal local reads',t=>{
  const cwd=temp(t), file='lc_probe_v023_0123456789.txt'
  const data=('a'.repeat(63)+'\n').repeat(1024)
  assert.equal(Buffer.byteLength(data),65536)
  writeFileSync(join(cwd,file),data)
  mkdirSync(join(cwd,'dir'))
  writeFileSync(join(cwd,'dir','large file.txt'),data)
  writeFileSync(join(cwd,'small'),'x'.repeat(12288))
  const wrap=(command,permission_mode='default')=>rewrite(cwd,{session_id:'probe',cwd,
    permission_mode,tool_name:'Bash',tool_input:{command}}, {},true)
  for (const mode of ['default','acceptEdits','dontAsk','plan']) {
    const event={hook_event_name:'PreToolUse',session_id:'probe',cwd,tool_name:'Bash',
      permission_mode:mode,tool_input:{command:'cat '+file}}
    assert.deepEqual(handle(cwd,event,true).hookSpecificOutput,
      {hookEventName:'PreToolUse',...wrap('cat '+file,mode)})
    for (const command of ['cat '+file,'Get-Content '+file,'gc .\\'+file,'TYPE ./'+file,
        'Cat "dir\\large file.txt"', "Get-Content 'dir/large file.txt'"]) {
      const out=wrap(command,mode)
      assert.equal(out?.permissionDecision,'allow',command)
      assert.match(out.updatedInput.command,/^& .*shell-runner\.js/)
      assert.ok(out.updatedInput.command.endsWith("'"+Buffer.from(command).toString('base64')+"'"))
    }
  }
  for (const command of ['cat C:\\dir\\file.txt','gc D:/file.txt']) {
    assert.equal(safeReadOrTest(command,undefined,true),'allow')
  }
  for (const command of ['cat '+file+' | head','cat file | evil','cat $(whoami)','cat $env:PATH','cat file; evil',
    'cat file:ads','cat C:relative','cat C:/file:ads','cat \\\\share\\file','cat //share/file','gc \\root',
    'type \\\\?\\C:\\file','cat \\\\.\\pipe\\name','gc env:PATH','cat "a[0]"','cat "*.txt"','cat `whoami`',
    'cat -n '+file,'gc -Wait '+file,'type a,b','cat a b','cat a & b','gc {x}','cat a > b','cat a < b',
    'cat a\nb','cat ../a','cat CON.txt','cat nul','cat AUX','cat @args','cat (x)','cat --% a','ls','rg word src',
    'head '+file,'cat.exe '+file,'./cat '+file,"'cat' "+file]) {
    assert.equal(safeReadOrTest(command,()=>assert.fail('stat attempted for '+command),true),undefined,command)
    assert.equal(wrap(command),undefined,command)
  }
  for (const file of ['small','missing','dir'])
    for (const name of ['cat','gc','Get-Content','type']) assert.equal(wrap(name+' '+file),undefined)
  for (const path of ['\\\\server\\share','//server/share','\\\\?\\UNC\\server\\share','\\\\.\\pipe']) {
    const x={session_id:'probe',cwd,tool_name:'exec_command',tool_input:{cmd:'cat '+file}}
    assert.equal(rewrite(cwd,{...x,cwd:path},{},true),undefined)
    assert.equal(rewrite(cwd,{...x,tool_input:{...x.tool_input,workdir:path}},{},true),undefined)
  }
  truncateSync(join(cwd,file),CAP)
  assert.equal(wrap('cat '+file)?.permissionDecision,'allow')
  truncateSync(join(cwd,file),CAP+1)
  assert.equal(wrap('cat '+file),undefined)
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
  const raw='cat data'
  const cwd=temp(t)
  writeFileSync(join(cwd,'data'),'a'.repeat(65536))
  const wrapped=rewrite(home,{session_id:'one',cwd,tool_name:'Bash',tool_input:{command:raw}}, {},true)
  assert.match(wrapped.updatedInput.command,/^& '/)
  assert.ok(wrapped.updatedInput.command.includes("a b''s"))
  assert.equal(safeReadOrTest('cat \\\\share\\path',undefined,true),undefined)
  const [exe,args]=shellCommand('Write-Output "ok 中文"',true)
  assert.equal(exe,'powershell.exe')
  assert.deepEqual(args.slice(0,-1),['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand'])
  const decoded=Buffer.from(args.at(-1),'base64').toString('utf16le')
  assert.match(decoded,/^\$ProgressPreference = 'SilentlyContinue'\n/)
  assert.match(decoded,/\[Console\]::OutputEncoding = \[Text.UTF8Encoding\]::new\(\$false\)/)
  assert.match(decoded,/Write-Output "ok 中文"\n\$success = \$\?/)
  assert.doesNotMatch(decoded,/PSDefaultParameterValues/)
  const readArgs=shellCommand('cat data',true)[1]
  assert.match(Buffer.from(readArgs.at(-1),'base64').toString('utf16le'),/Get-Content:Encoding.*'UTF8'\ncat data\n/)
  if (process.platform==='win32') {
    const run=spawnSync(exe,args,{encoding:'utf8'})
    assert.equal(run.status,0)
    assert.equal(run.stdout.trim(),'ok 中文')
    writeFileSync(join(cwd,'data'),'测试 UTF-8 ✓\n')
    const read=spawnSync(exe,readArgs,{cwd,encoding:'utf8'})
    assert.equal(read.status,0,read.stderr)
    assert.equal(read.stdout.trim(),'测试 UTF-8 ✓')
    assert.equal(spawnSync(exe,shellCommand('exit 17',true)[1]).status,17)
  }
})

test('Windows bypassPermissions probes the literal backslash path before POSIX parsing',t=>{
  const cwd=temp(t)
  writeFileSync(join(cwd,'probe.txt'),'x'.repeat(65536))
  writeFileSync(join(cwd,'.probe.txt'),'tiny')
  const wrap=command=>rewrite(cwd,{session_id:'probe',cwd,permission_mode:'bypassPermissions',
    tool_name:'Bash',tool_input:{command}}, {},true)
  assert.equal(wrap('cat .\\probe.txt')?.permissionDecision,'allow')
  assert.equal(wrap('cat .probe.txt'),undefined)
  assert.equal(wrap('Get-Content .\\.probe.txt'),undefined)
})
