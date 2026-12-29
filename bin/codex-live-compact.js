#!/usr/bin/env node
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { version } from '../src/bundle.js'
import { manage, manageSession, doctor } from '../src/manager.js'
import { context } from '../src/context.js'
import { startProxy, loopback } from '../src/proxy.js'
import { sanitizedError } from '../src/diagnostics.js'
import { stats } from '../src/shadow.js'

try {
  const {values,positionals} = parseArgs({allowPositionals:true,options:{
    'codex-home':{type:'string'},'dry-run':{type:'boolean'},'purge-shadow':{type:'boolean'},
    port:{type:'string'},upstream:{type:'string'},'print-config':{type:'boolean'},
    json:{type:'boolean'},session:{type:'string'},help:{type:'boolean'},version:{type:'boolean'}
  }})
  const command = positionals[0]
  const home = resolve(values['codex-home'] || process.env.CODEX_HOME || join(homedir(),'.codex'))
  const usage = 'codex-live-compact install|uninstall|doctor|stats [--codex-home DIR] [--json]\ninstall [--dry-run]   uninstall [--purge-shadow]   stats [--session ID]\npreset latest|paper-v1|experimental --session ID   freeze|unfreeze|disable|enable --session ID\nproxy [--port 0|PORT] [--upstream https://api.openai.com/v1] [--print-config]'
  if (values.help || values.version) console.log(values.version ? version : usage)
  else if (command==='proxy') {
    if (positionals.length!==1 || values.session || values['dry-run'] || values['purge-shadow']) throw Error(usage)
    const server = await startProxy({home,port:values.port,upstream:values.upstream})
    const url = 'http://'+loopback+':'+server.address().port+'/v1'
    if (values['print-config']) console.log(['[model_providers.live_compact_api]',
      'name = "Live Compact API"','base_url = "'+url+'"','wire_api = "responses"',
      'env_key = "OPENAI_API_KEY"','requires_openai_auth = false','supports_websockets = false'].join('\n'))
    else console.log(JSON.stringify({base_url:url}))
    for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>server.close())
  }
  else if (['preset','freeze','unfreeze','disable','enable'].includes(command)) {
    if (!values.session || positionals.length!==(command==='preset'?2:1) || values['dry-run'] || values['purge-shadow']) throw Error(usage)
    console.log(JSON.stringify(manageSession(home,values.session,command,positionals[1])))
  }
  else {
    if (positionals.length !== 1 || !['install','uninstall','doctor','stats'].includes(command) ||
        (values['purge-shadow'] && command!=='uninstall') || (values['dry-run'] && command!=='install') ||
        (values.session && command!=='stats')) throw Error(usage)
    const result = command==='stats' ? (values.session ? context(home,values.session,{action:'stats'}) : stats(home)) : command==='doctor' ? doctor(home) :
      manage(home,{remove:command==='uninstall',dryRun:values['dry-run'],purge:values['purge-shadow']})
    console.log(JSON.stringify(result,null,values.json ? 0 : 2))
    if (result.ok === false) process.exitCode = 1
  }
} catch(e) {
  const safe = sanitizedError(e,'cli')
  const error = process.argv.slice(2).some(arg=>arg==='stats' || arg==='doctor') ||
    e.code==='ESHADOWACL' || Number.isInteger(e.status) ? safe.category+' / '+safe.code : e.message
  console.error(process.argv.includes('--json') ? JSON.stringify({error}) : error)
  process.exitCode = 1
}
