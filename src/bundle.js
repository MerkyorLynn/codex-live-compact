import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { digest, readFile } from './shadow.js'

const source = fileURLToPath(new URL('../', import.meta.url))
export const name = 'live-compact', pluginId = name+'@'+name
export const version = '0.1.0'
export const events = ['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','PostModelRequest','PreCompact','PostCompact']
export const paths = home => {
  const base = join(home,name)
  const market = join(base,'marketplace')
  return {base,market,plugin:join(market,'plugins',name),cache:join(home,'plugins','cache',name,name,version)}
}
export const json = data => JSON.stringify(data,null,2)+'\n'
export const marketFile = '.agents/plugins/marketplace.json'
export const manifest = '.codex-plugin/plugin.json'
export const marketData = () => readFile(join(source,marketFile))
const quote = s => process.platform === 'win32' ? '"'+s.replaceAll('"','""')+'"' : "'" + s.replaceAll("'", "'\\''") + "'"

function u64(n) {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64LE(BigInt(n))
  return bytes
}
export function fingerprint(files) {
  const hash = createHash('sha256').update('codex-plugin-bundle-v1')
  function walk(rel) {
    const path = Buffer.from(rel)
    hash.update(u64(path.length)).update(path)
    if (files.has(rel)) {
      const data = files.get(rel)
      hash.update('file').update(u64(data.length)).update(data)
    } else {
      hash.update('directory')
      const prefix = rel && rel+'/'
      const children = [...files.keys()].filter(k=>k.startsWith(prefix)).map(k=>k.slice(prefix.length).split('/')[0])
      for (const child of [...new Set(children)].sort()) walk(prefix+child)
    }
  }
  walk('')
  return 'sha256:'+hash.digest('hex')
}
export function bundle(home) {
  const {cache} = paths(home)
  const files = new Map()
  for (const key of [manifest,'.mcp.json','skills/live-compact/SKILL.md','assets/logo.svg','assets/composer-icon.svg'])
    files.set(key,readFile(join(source,'plugins',name,key)))
  for (const key of ['shadow','bridge','context','mcp-server','index','shell-runner','ingress','penro-policy'])
    files.set('src/'+key+'.js',readFile(join(source,'src',key+'.js')))
  files.set('package.json',Buffer.from(json({name,version,type:'module'})))
  for (const key of ['LICENSE','LICENSE-PENRO','NOTICE']) files.set(key,readFile(join(source,key)))
  const mcp = JSON.parse(files.get('.mcp.json'))
  const server = mcp.mcpServers.live_compact
  server.command = process.execPath
  server.args = [join(cache,'src','mcp-server.js'),home]
  files.set('.mcp.json',Buffer.from(json(mcp)))
  const command = [process.execPath,join(cache,'src','index.js'),home].map(quote).join(' ')
  const plugin = JSON.parse(files.get(manifest))
  const hooks = {}
  const hashes = {}
  for (const event of events) {
    const name = event.replace(/[A-Z]/g, c=>'_'+c.toLowerCase()).slice(1)
    const handler = {async:false,command,timeout:30,type:'command'}
    hooks[event] = [{hooks:[handler]}]
    const key = pluginId+':plugin.json#hooks[0]:'+name+':0:0'
    hashes[key] = 'sha256:'+digest(JSON.stringify({event_name:name,hooks:[handler]}))
  }
  plugin.hooks = {hooks}
  files.set(manifest,Buffer.from(json(plugin)))
  return {files,hashes,content:fingerprint(files),server}
}
