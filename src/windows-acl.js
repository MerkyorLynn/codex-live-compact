import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const system32 = join(process.env.SystemRoot || 'C:\\Windows','System32')
const options = {encoding:'utf8',stdio:'pipe',windowsHide:true,timeout:15000}
export const aclError = () => Object.assign(Error('Shadow ACL unavailable'),{code:'ESHADOWACL'})
const sidPattern = /^S-1-\d+(?:-\d+)+$/

// Read only OWNER_SECURITY_INFORMATION and DACL_SECURITY_INFORMATION. The
// path is data, never interpolated into the script or a shell command.
const inspect = Buffer.from(`
$ErrorActionPreference = 'Stop'
$acl = [IO.Directory]::GetAccessControl($env:LC_ACL_PATH, [Security.AccessControl.AccessControlSections]'Owner, Access')
$sd = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
if ($null -eq $sd.DiscretionaryAcl) { throw 'Missing DACL' }
$rules = @(foreach ($ace in $sd.DiscretionaryAcl) {
  @{sid=$ace.SecurityIdentifier.Value; type=$ace.AceType.ToString(); flags=[int]$ace.AceFlags}
})
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
@{user=$id.User.Value; owner=$sd.Owner.Value;
  admin=([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);
  protected=$acl.AreAccessRulesProtected; rules=$rules} | ConvertTo-Json -Compress -Depth 4
`,'utf16le').toString('base64')

function privateAcl({user,owner,admin,protected:protectedDacl,rules}) {
  // Elevated processes can create directories owned by BUILTIN\Administrators.
  const trustedOwner = owner===user || owner==='S-1-5-18' || (admin===true && owner==='S-1-5-32-544')
  if (!trustedOwner || !protectedDacl) return
  let allowed = false, inheritsFiles = false
  for (const {sid,type,flags} of rules) {
    if ((sid!==user && sid!=='S-1-5-18') || !Number.isInteger(flags) || flags<0 || flags>15) return
    // Explicit denial of WRITE_DAC does not make a private directory public.
    if (type==='AccessDenied') continue
    if (type!=='AccessAllowed') return
    if (sid===user) {
      if (!(flags & 8)) allowed = true // not inherit-only
      if (flags & 1) inheritsFiles = true // object inheritance
    }
  }
  if (allowed) return {inheritsFiles}
}

let user
function verify(path) {
  const raw = execFileSync(join(system32,'WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',inspect],
    {...options,env:{...process.env,LC_ACL_PATH:path}})
  const acl = JSON.parse(raw)
  if (!sidPattern.test(acl.user) || !sidPattern.test(acl.owner) || !Array.isArray(acl.rules) ||
      typeof acl.protected!=='boolean') throw aclError()
  user = acl.user
  return privateAcl(acl)
}

export function tighten(path,directory) {
  try {
    user ??= execFileSync(join(system32,'whoami.exe'),['/user','/fo','csv','/nh'],options)
      .match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!user) throw aclError()
    execFileSync(join(system32,'icacls.exe'),[path,'/inheritance:r','/grant:r',
      '*'+user+':'+(directory ? '(OI)(CI)' : '')+'F'],options)
  } catch { throw aclError() }
}

export function checkAcl(path,{created=false,write=false}={}) {
  try {
    const existing = !created && verify(path)
    if (existing) return existing
    if (!write) throw aclError()
    tighten(path,true)
    // /grant:r does not remove explicit ACEs for other principals.
    const result = verify(path)
    if (!result) throw aclError()
    return result
  } catch { throw aclError() }
}
