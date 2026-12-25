import { shellInputs } from './penro-read-targets.js'

// A retention hint only. Never use this classifier to grant shell permission.
export function targetedRead(cmd) {
  if (/[;&<>\r\n`]|\$\(|\b(?:system|getline)\b|--(?:pre|in-place)\b/.test(cmd)) return false
  // A quoted pipe in a search pattern or jq filter is part of one operand.
  const stages = cmd.replace(/'[^']*'|"[^"]*"/g,word=>word.replaceAll('|',' ')).split('|')
  if (!stages.every(stage=>/^\s*(?:cat|sed|nl|head|tail|jq|awk|grep|rg)(?:\s|$)/.test(stage))) return false
  return shellInputs(stages[0]).some(file=>file!=='-')
}

// Parse a deliberately small literal shell grammar. Reject substitutions even
// inside quotes. No backslash escapes on POSIX, no PowerShell expressions.
function words(stage,win) {
  const result = []
  for (let i=0;i<stage.length;) {
    if (stage[i]===' ') { i++; continue }
    const part = /^(?:'([^']*)'|"([^"]*)"|([^ "'\t]+))(?= |$)/.exec(stage.slice(i))
    if (!part) return
    const value = part[1] ?? part[2] ?? part[3]
    if (!value || (!win && value.includes('\\')) ||
        !(part[3] ? /^[a-zA-Z0-9_./:=,@%+\\-]+$/ : /^[a-zA-Z0-9_./:=,@%+\\ *?\[\]^-]+$/).test(value) ||
        (win && /[,@]|^\\|^\/\/|:.*:/.test(value))) return
    result.push(value)
    i+=part[0].length
  }
  return result
}
const tests = /^(?:(?:npm|pnpm|yarn|go) test|node --test|pytest|cargo (?:test|check))(?: (?:-[qvx]+|--quiet|--verbose|--workspace|--all|--offline|--locked|--all-targets|--runInBand|\.\/\.\.\.|[a-zA-Z0-9_./]+))*/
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
  jq:/^-[rcesMC]+$/,
  git:/^(?:--(?:short|branch|porcelain|stat|name-only|name-status|oneline|cached|staged|no-color|patch|no-ext-diff|no-textconv|show-toplevel|abbrev-ref|verify|all|graph|decorate|files-with-matches)|-[0-9]+|-[nU]\d*|-[sbuipFlz]+)$/
}
function allowed(parts,pipe,catEligible) {
  const [name,...args] = parts
  if (pipe && !['head','tail','wc','rg','grep','jq'].includes(name)) return false
  if (!Object.hasOwn(options,name) || args.includes('-')) return false
  if (name==='git' && !['status','diff','show','log','grep','rev-parse','ls-files'].includes(args[0])) return false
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
  const stages = cmd.split('|')
  let approval = 'allow'
  for (let i=0;i<stages.length;i++) {
    const parts = words(stages[i],win)
    if (!parts?.length) return
    const literal = parts.join(' ')
    // Project scripts, repository helpers and Windows aliases may run code.
    if (!i && tests.exec(literal)?.[0]===literal && !parts.some(a=>a.includes(' '))) approval = 'ask'
    else if (!allowed(parts,i>0,catEligible)) return
    if (win || parts[0]==='git') approval = 'ask'
  }
  return approval
}
