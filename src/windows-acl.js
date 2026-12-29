import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const system32 = join(process.env.SystemRoot || 'C:\\Windows','System32')
const icaclsPath = join(system32,'icacls.exe')
const options = {encoding:'utf8',stdio:'pipe',windowsHide:true,timeout:15000}
export const aclError = () => Object.assign(Error('Shadow ACL unavailable'),{code:'ESHADOWACL'})
const sidPattern = /^S-1-\d+(?:-\d+)+$/

let user
function currentUser() {
  if (!user) {
    const csv = execFileSync(join(system32,'whoami.exe'),['/user','/fo','csv','/nh'],options)
    const sid = csv.trim().match(/^"(?:[^"\r\n]|"")*","([^"\r\n]+)"$/)?.[1]
    if (!sidPattern.test(sid)) throw aclError()
    user = sid
  }
  return user
}

function trustee(raw,user) {
  if (raw==='SY') return 'S-1-5-18'
  if (raw==='BA') return 'S-1-5-32-544'
  if (raw==='LA' && /^S-1-5-21-\d+-\d+-\d+-500$/.test(user)) return user
  return raw
}

function parseFlags(raw,pattern) {
  const flags = raw.match(pattern) || []
  if (flags.join('')===raw && new Set(flags).size===flags.length) return flags
}

function validRights(type,rights) {
  // Sandbox denials may restrict WRITE_DAC and WRITE_OWNER, including both
  // in one mask. Never ignore additional bits or unknown symbolic rights.
  if (/^0x[\da-f]{1,8}$/i.test(rights)) {
    const mask = Number(rights)
    return mask!==0 && (type==='A' || (mask & ~(0x40000 | 0x80000))===0)
  }
  if (type==='D') return /^(?:WD|WO)+$/.test(rights)
  return /^(?:[FG][ARWX]|RC|SD|WD|WO|CC|DC|LC|SW|RP|WP|DT|LO|CR)+$/.test(rights)
}

function privateAcl(text,user) {
  // /save writes a filename and a descriptor. Ignore drive letters and the SACL.
  const lines = text.trim().split(/\r?\n/)
  const index = lines.findIndex(line=>/D:(?![\\/])/.test(line))
  if (index!==lines.length-1 || index>1) return
  const line = lines[index].trim()
  const dacl = line.slice(line.indexOf('D:')+2).split('S:',1)[0]
  const start = dacl.indexOf('(')
  if (start<0 || !parseFlags(dacl.slice(0,start),/P|AI|AR/g)?.includes('P')) return

  let allowed = false, inheritsFiles = false
  // Sticky matching prevents a malformed or unsupported ACE from being skipped.
  const ace = /\(([^()]*)\)/y
  ace.lastIndex = start
  while (ace.lastIndex<dacl.length) {
    const fields = ace.exec(dacl)?.[1].split(';')
    if (fields?.length!==6) return
    const [type,rawFlags,rights,objGuid,inhObjGuid,rawTrustee] = fields
    const flags = parseFlags(rawFlags,/OI|CI|IO/g)
    if (!flags || objGuid || inhObjGuid) return
    const sid = trustee(rawTrustee,user)
    if (sid!==user && sid!=='S-1-5-18') return
    if ((type!=='A' && type!=='D') || !validRights(type,rights)) return
    if (type==='A' && sid===user) {
      if (!flags.includes('IO')) allowed = true
      if (flags.includes('OI')) inheritsFiles = true
    }
  }
  if (allowed) return {inheritsFiles}
}

function verify(path) {
  const sid = currentUser()
  const verifyFile = join(tmpdir(),'codex-acl-'+randomUUID()+'.sddl')
  try {
    execFileSync(icaclsPath,[path,'/save',verifyFile],options)
    const bytes = readFileSync(verifyFile)
    // The ASCII D: token contains NUL bytes in UTF-16LE even without a BOM.
    const encoding = bytes.includes(0) ? 'utf-16le' : 'utf-8'
    return privateAcl(new TextDecoder(encoding,{fatal:true}).decode(bytes),sid)
  } finally { rmSync(verifyFile,{force:true}) }
}

// A restore record must name exactly one child. A UNC share root can have
// a nonempty basename even though it is its own parent.
function requireChild(path) {
  const name = basename(path)
  if (!name || name==='.' || name==='..' || /[\r\n]/.test(name) || dirname(path)===path) throw aclError()
}

function restorePrivateAcl(path,directory,sid) {
  const sddl = 'D:P(A;'+(directory ? 'OICI' : '')+';FA;;;'+sid+')'
  const restoreFile = join(tmpdir(),'codex-acl-restore-'+randomUUID()+'.sddl')
  const data = Buffer.concat([Buffer.from([0xff,0xfe]),
    Buffer.from(`${basename(path)}\r\n${sddl}\r\n`,'utf16le')])
  try {
    writeFileSync(restoreFile,data,{mode:0o600,flag:'wx'})
    execFileSync(icaclsPath,[dirname(path),'/restore',restoreFile],options)
  } finally { rmSync(restoreFile,{force:true}) }
}

export function tighten(path,directory) {
  try {
    requireChild(path)
    const sid = currentUser()
    execFileSync(icaclsPath,[path,'/inheritance:r','/grant:r',
      '*'+sid+':'+(directory ? '(OI)(CI)' : '')+'F'],options)
    let result = verify(path)
    if (!result) {
      // /grant:r can leave explicit ACEs for other principals. Replace the
      // entire DACL once, then check what Windows actually applied.
      restorePrivateAcl(path,directory,sid)
      result = verify(path)
    }
    if (!result) throw aclError()
    return result
  } catch { throw aclError() }
}

export function checkAcl(path,{created=false,write=false}={}) {
  try {
    if (!created) {
      requireChild(path)
      const existing = verify(path)
      if (existing) return existing
    }
    if (!write) throw aclError()
    return tighten(path,true)
  } catch { throw aclError() }
}
