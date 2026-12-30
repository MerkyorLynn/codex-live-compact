import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { digest, normalizeComparablePath, readFile, realPath, samePath } from './shadow.js'
import { version } from './diagnostics.js'
import { isLocalProviderId, isLocalEndpointUrl } from './penro-rates.js'

export const name = 'live-compact', pluginId = name+'@'+name
export const paths = home => {
  const base = join(home,name)
  const market = join(base,'marketplace')
  return {base,market,plugin:join(market,'plugins',name),cache:join(home,'plugins','cache',name,name,version)}
}

// Track lexical context so table-shaped text in multiline values stays inert.
function scan(text) {
  const lines = []
  let quote = '', depth = 0
  for (const match of text.matchAll(/[^\n]+|\n/g)) {
    const line = match[0]
    if (line === '\n') continue
    if (!quote && depth === 0) {
      const header = /^\s*\[(?!\[)(.+?)\]\s*(?:#.*)?$/.exec(line.trim())
      const table = header?.[1].replace(/"(?:[^"\\]|\\.)*"|'[^']*'|\s+/g,
        part=>part.trim() ? part.slice(1,-1) : '')
      lines.push({line:line.trim(),at:match.index,end:match.index+line.replace(/\r$/,'').length,table})
    }
    for (let i=0;i<line.length;i++) {
      const c = line[i]
      if (quote) {
        if (quote[0] === '"' && c === '\\') { i++; continue }
        if (line.startsWith(quote,i)) {
          i += quote.length-1
          if (quote.length === 3) while (line[i+1] === c) i++
          quote = ''
        }
      } else if (c === '#') break
      else if (c === '"' || c === "'") {
        quote = line.startsWith(c.repeat(3),i) ? c.repeat(3) : c
        i += quote.length-1
      } else if ('[{'.includes(c)) depth++
      else if (']}'.includes(c)) depth--
    }
    if (quote.length === 1 || depth < 0) throw Error('Cannot safely edit TOML')
  }
  if (quote || depth) throw Error('Incomplete TOML')
  return lines
}

// Only scalar host settings can affect policy. Ignore inline tables, arrays
// and unrelated sections, including content embedded in multiline strings.
const scalar = raw => raw.startsWith('"') ? JSON.parse(raw)
  : raw.startsWith("'") ? raw.slice(1,-1) : Number(raw.replaceAll('_',''))
// Match complete paths before decoding segments. A quoted dot is part of a name.
const keyPart = /(?:[\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')/g
const keyPath = String.raw`(${keyPart.source}(?:\s*\.\s*${keyPart.source})*)`
const hostHeader = new RegExp(String.raw`^\[\s*${keyPath}\s*\]\s*(?:#.*)?$`)
const hostField = new RegExp(String.raw`^${keyPath}\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|\+?\d(?:_?\d)*)\s*(?:#.*)?$`)
const segments = key => key.match(keyPart).map(part=>/^["']/.test(part) ? scalar(part) : part)
const hostKeys = new Set(['profile','model_context_window','model_auto_compact_token_limit','model_provider','openai_base_url','base_url'])
// Also exclude the base_url alias of openai_base_url in trusted projects.
const forbiddenProjectKeys = new Set(['profile','model_provider','openai_base_url','base_url','model_providers','profiles'])
function hostLayer(text,{projects,projectLayer=false}={}) {
  const sections = new Map()
  let table = []
  for (const {line} of scan(text)) {
    if (line.startsWith('[')) {
      const header = hostHeader.exec(line)
      table = header && segments(header[1])
      continue
    }
    const field = table && hostField.exec(line)
    if (!field) continue
    const path = [...table,...segments(field[1])]
    if (projectLayer && forbiddenProjectKeys.has(path[0])) continue
    const key = path.pop(), raw = field[2]
    // Only the home layer receives the trust map.
    if (projects && key==='trust_level' && path.length===2 && path[0]==='projects' && isAbsolute(path[1])) {
      const trust = scalar(raw)
      if (trust==='trusted' || trust==='untrusted') projects.set(normalizeComparablePath(resolve(path[1])),trust)
      continue
    }
    if (!hostKeys.has(key)) continue
    const number = key==='model_context_window' || key==='model_auto_compact_token_limit'
    const value = scalar(raw)
    if (number ? !Number.isSafeInteger(value) || value<=0 : typeof value!=='string') continue
    const section = JSON.stringify(path)
    if (!sections.has(section)) sections.set(section,{})
    sections.get(section)[key==='openai_base_url' ? 'base_url' : key] = value
  }
  return sections
}
function resolveLayers(layers) {
  const get = (layer,...path)=>layer.get(JSON.stringify(path))
  const profile = layers.map(layer=>get(layer)?.profile).findLast(Boolean)
  const merged = (...path) => Object.assign({},...layers.flatMap(layer=>[
    get(layer,...path),profile && get(layer,'profiles',profile,...path)
  ]))
  const active = merged()
  const provider = active.model_provider
  const baseUrl = merged('model_providers',provider ?? 'openai').base_url ?? active.base_url
  return {configWindow:active.model_context_window,autoCompactLimit:active.model_auto_compact_token_limit,
    provider,baseUrl}
}
export function parseHostConfig(text) {
  return resolveLayers([hostLayer(text)])
}
function projectDirs(projects,cwd) {
  if (!projects.size || typeof cwd!=='string' || !isAbsolute(cwd)) return []
  const dirs = []
  let root = -1
  for (let dir=resolve(cwd);;dir=dirname(dir)) {
    const trust = projects.get(normalizeComparablePath(dir))
    if (trust==='untrusted') break
    if (trust==='trusted') root = dirs.length
    dirs.push(dir)
    if (dir===dirname(dir)) break
  }
  return dirs.slice(0,root+1).reverse()
}
export function readHostConfig(home=process.env.CODEX_HOME,cwd=process.cwd()) {
  if (!home) return {}
  const projects = new Map()
  const load = dir => readFile(join(dir,'config.toml'),1024**2).toString('utf8')
  let base
  try {
    base = hostLayer(load(home),{projects})
  } catch { return {} } // An unavailable or incomplete config must not break a hook.
  const layers = [base]
  const dirs = projectDirs(projects,cwd)
  let root
  for (const dir of dirs) {
    const config = join(dir,'.codex')
    try {
      root ??= realPath(dirs[0])
      // A linked descendant must not extend the home trust grant to another tree.
      if (!samePath(realPath(config),join(root,relative(dirs[0],dir),'.codex'))) continue
      layers.push(hostLayer(load(config),{projectLayer:true}))
    } catch { /* Missing or incomplete project layers leave earlier settings intact. */ }
  }
  return resolveLayers(layers)
}
export function applyHostConfig(home,s,cwd) {
  // The proxy and archive runner can be launched outside the hook's project.
  if (typeof cwd==='string' && isAbsolute(cwd)) s.configCwd = cwd
  const {configWindow,autoCompactLimit,provider,baseUrl} = readHostConfig(home,s.configCwd ?? s.proxy?.configCwd)
  s.configWindow = configWindow
  // Retain only a routing hint. A provider URL can contain private data.
  s.configLocal = isLocalProviderId(provider) || isLocalEndpointUrl(baseUrl) || undefined
  updateAutoCompactLimit(s,{configuredAutoCompactLimit:autoCompactLimit})
}
// Keep the public session limit effective while refreshing either source independently.
export function updateAutoCompactLimit(s,update) {
  if (s.autoCompactLimit && !s.configuredAutoCompactLimit && !s.reportedAutoCompactLimit) {
    // Older sessions stored one limit and a flag identifying its source.
    if (s.limitFromConfig) s.configuredAutoCompactLimit = s.autoCompactLimit
    else s.reportedAutoCompactLimit = s.autoCompactLimit
    delete s.limitFromConfig
  }
  Object.assign(s,update)
  const limit = Math.min(s.configuredAutoCompactLimit ?? Infinity,s.reportedAutoCompactLimit ?? Infinity)
  s.autoCompactLimit = Number.isFinite(limit) ? limit : undefined
}
export function parseUsableWindow(value) {
  const parts = /^(\d+)(?:\.(\d+))?([km]?)$/i.exec(String(value ?? '').trim())
  if (!parts) return
  const [,whole,fraction='',suffix] = parts
  const places = {k:3,m:6}[suffix.toLowerCase()] ?? 0
  if (fraction.length>places) return
  const tokens = Number(whole+fraction.padEnd(places,'0'))
  if (Number.isSafeInteger(tokens) && tokens>0) return tokens
}
export function billingMode(value=process.env.CODEX_LIVE_COMPACT_BILLING_MODE) {
  const mode = value?.trim().toLowerCase()
  return ['local','flat','metered'].includes(mode) ? mode : 'auto'
}

const start = '# codex-live-compact begin ', end = '# codex-live-compact end'
export function strip(text) {
  const lines = scan(text)
  let prev = 0, out = ''
  for (let i=0;i<lines.length;i++) {
    const a = lines[i]
    if (a.line === end) throw Error('Unpaired configuration marker')
    if (!a.line.startsWith(start)) continue
    const eol = text.slice(a.at-2,a.at) === '\r\n' ? '\r\n' : '\n'
    const begin = a.at-eol.length
    const b = lines.slice(i+1).find(l=>l.line === end)
    if (!b || begin < prev || text.slice(begin,a.at) !== eol ||
        digest(text.slice(a.end+eol.length,b.at)) !== a.line.slice(start.length)) throw Error('Edited Live Compact block. Restore it before changing installation.')
    out += text.slice(prev,begin)
    prev = b.end
    i = lines.indexOf(b)
  }
  return out + text.slice(prev)
}
export function merge(original,home,bundle) {
  let text = strip(original)
  const lines = scan(text)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const block = body => {
    const raw = body.join(eol)+eol
    return eol+start+digest(raw)+eol+raw+end
  }
  let section = ""
  for (const {table,line} of lines) {
    if (table) section = table
    if (line.startsWith('#')) continue
    if (table === 'marketplaces.live-compact' || table === 'plugins.'+pluginId ||
        (line.includes(pluginId+':plugin.json#') || line.includes(pluginId+':hooks.json:')) || !section && /^(?:marketplaces|plugins|hooks)(?:\s*=|\s*\.\s*(?:state|["']?live-compact))/.test(line) ||
        /^state\s*=/.test(line) && section==='hooks')
      throw Error('Conflicting or inline plugin configuration. No changes made.')
  }
  const trust = Object.entries(bundle.hashes).map(([key,hash]) => JSON.stringify(key)+
    ' = { trusted_hash = "'+hash+'", trusted_content_hash = "'+bundle.content+'" }')
  const hooks = lines.find(l=>l.table === 'hooks.state')
  if (hooks) text = text.slice(0,hooks.end)+block(trust)+text.slice(hooks.end)
  return text + block(['[marketplaces.live-compact]','source_type = "local"',
    'source = '+JSON.stringify(paths(home).market),'[plugins."'+pluginId+'"]','enabled = true',
    ...(hooks ? [] : ['[hooks.state]',...trust])])
}
