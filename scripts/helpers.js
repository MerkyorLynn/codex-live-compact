import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
export function temp(t) {
  const dir = mkdtempSync(join(process.platform==='win32'?tmpdir():'/tmp','codex-lc-unit-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
