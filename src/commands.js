import { shellInputs } from './penro-read-targets.js'

// One PowerShell Get-Content path. Exclude providers, drive-relative paths,
// streams, device names, wildcards, parameter binding and expression syntax.
export function windowsReadPath(cmd) {
  const match = /^ *(?:cat|gc|type|Get-Content) +(?:'([^']+)'|"([^"]+)"|([^ ]+)) *$/i.exec(cmd)
  if (!match) return
  const file = match[1] ?? match[2] ?? match[3]
  const path = file.replace(/^[a-z]:[\\/]/i,'')
  if (file.startsWith('-') || !/^[a-zA-Z0-9_. \\/-]+$/.test(path)) return
  for (const part of path.split(/[\\/]/)) {
    if (!part || part==='..' || part.trim()!==part || (part!=='.' && part.endsWith('.')) ||
        /^(?:con|prn|aux|nul|com\d|lpt\d) *(?:\.|$)/i.test(part)) return
  }
  return file
}

// A retention hint only. Never use this classifier to grant shell permission.
export function targetedRead(cmd) {
  if (windowsReadPath(cmd)) return true
  if (/[;&<>\r\n`]|\$\(|\b(?:system|getline)\b|--(?:pre|in-place)\b/.test(cmd)) return false
  // A quoted pipe in a search pattern or jq filter is part of one operand.
  const stages = cmd.replace(/'[^']*'|"[^"]*"/g,word=>word.replaceAll('|',' ')).split('|')
  if (!stages.every(stage=>/^\s*(?:cat|sed|nl|head|tail|jq|awk|grep|rg)(?:\s|$)/.test(stage))) return false
  return shellInputs(stages[0]).some(file=>file!=='-')
}

// Literal POSIX words only. Reject substitutions even inside quotes.
function words(stage) {
  const result = []
  for (let i=0;i<stage.length;) {
    if (stage[i]===' ') { i++; continue }
    const part = /^(?:'([^']*)'|"([^"]*)"|([^ "'\t]+))(?= |$)/.exec(stage.slice(i))
    if (!part) return
    const value = part[1] ?? part[2] ?? part[3]
    if (!value || !(part[3] ? /^[a-zA-Z0-9_./:=,@%+-]+$/ : /^[a-zA-Z0-9_./:=,@%+ *?\[\]^-]+$/).test(value)) return
    result.push(value)
    i+=part[0].length
  }
  return result
}
const options = {
  cat:/^-[benstuvAET]+$/,
  ls:/^-[alhRrtSFidn1Ap]+$/,
  du:/^(?:-[shakmdx]+|--max-depth=\d+)$/,
  wc:/^-[lwcmL]+$/,
  head:/^(?:-\d+|-[nc]\d*|--(?:lines|bytes)=\d+)$/,
  tail:/^(?:-\d+|-[nc]\d*|--(?:lines|bytes)=\d+)$/,
  find:/^-(?:name|iname|path|type|size|maxdepth|mindepth|mtime|print|print0|empty|not|o|a|depth|xdev)$/,
  rg:/^(?:-[niwFvclSHhrou]+|-[ABCm]\d*|--(?:hidden|files|no-heading|files-with-matches|line-number|no-config|stats|count))$/,
  grep:/^(?:-[niwFvclSHhrRoEI]+|-[ABCm]\d*|--(?:files-with-matches|line-number|count))$/,
  jq:/^-[rcesMC]+$/
}
function allowed(parts,pipe,catEligible) {
  const [name,...args] = parts
  if (pipe && !['head','tail','wc','rg','grep','jq'].includes(name)) return false
  if (!Object.hasOwn(options,name) || args.includes('-')) return false
  if (args.some(a=>a.startsWith('-') && a!=='--' && !options[name].test(a))) return false
  const operands = args.filter(a=>!a.startsWith('-'))
  if (name==='cat') return operands.length>0 && catEligible(args)
  if (['head','tail','wc'].includes(name)) return pipe || operands.length>Number(args.includes('-n') || args.includes('-c'))
  if (name==='rg') return args.includes('--files') || operands.length>=1
  if (['grep','jq'].includes(name)) return operands.length>=(pipe?1:2)
  return true
}
export function safeReadOrTest(cmd,catEligible=()=>true,win=process.platform==='win32') {
  if (/[\r\n\t]|live-compact|shell-runner|\/(?:dev|proc)\/|:\/\//i.test(cmd)) return
  // Codex requires allow for every replacement. Leave Git, project tests
  // and all other unrecognized commands to the host's own approval flow.
  if (win) {
    const file = windowsReadPath(cmd)
    if (file && catEligible([file])) return 'allow'
    return
  }
  const stages = cmd.split('|')
  for (let i=0;i<stages.length;i++) {
    const parts = words(stages[i])
    if (!parts?.length || !allowed(parts,i>0,catEligible)) return
  }
  return 'allow'
}
