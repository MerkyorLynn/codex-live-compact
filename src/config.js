import { digest } from './shadow.js'
import { paths, pluginId } from './bundle.js'

// Track lexical context so table-shaped text in multiline values stays inert.
function scan(text) {
  const lines = []
  let quote = '', depth = 0
  for (const match of text.matchAll(/[^\n]+|\n/g)) {
    const line = match[0]
    if (line === '\n') continue
    if (!quote && depth === 0) {
      const header = /^\s*\[(?!\[)(.+?)\]\s*(?:#.*)?$/.exec(line.trim())
      const table = header?.[1].replace(/["'\s]/g,'')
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
