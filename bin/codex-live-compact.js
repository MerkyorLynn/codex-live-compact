#!/usr/bin/env node
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { manage, doctor } from '../src/manager.js'
import { stats } from '../src/shadow.js'

try {
  const {values,positionals} = parseArgs({allowPositionals:true,options:{
    'codex-home':{type:'string'},'dry-run':{type:'boolean'},'purge-shadow':{type:'boolean'},
    json:{type:'boolean'},session:{type:'string'},help:{type:'boolean'},version:{type:'boolean'}
  }})
  const command = positionals[0]
  const home = resolve(values['codex-home'] || process.env.CODEX_HOME || join(homedir(),'.codex'))
  const usage = 'codex-live-compact install|uninstall|doctor|stats [--codex-home DIR] [--json]\ninstall [--dry-run]   uninstall [--purge-shadow]   stats [--session ID]'
  if (values.help || values.version) console.log(values.version ? '0.1.0' : usage)
  else {
    if (positionals.length !== 1 || !['install','uninstall','doctor','stats'].includes(command) ||
        (values['purge-shadow'] && command!=='uninstall') || (values['dry-run'] && command!=='install') ||
        (values.session && command!=='stats')) throw Error(usage)
    const result = command==='stats' ? stats(home,values.session) : command==='doctor' ? doctor(home) :
      manage(home,{remove:command==='uninstall',dryRun:values['dry-run'],purge:values['purge-shadow']})
    console.log(JSON.stringify(result,null,values.json ? 0 : 2))
    if (result.ok === false) process.exitCode = 1
  }
} catch(e) {
  console.error(process.argv.includes('--json') ? JSON.stringify({error:e.message}) : e.message)
  process.exitCode = 1
}
