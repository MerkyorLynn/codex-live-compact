import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
export function temp(t) {
  const dir = mkdtempSync(join(tmpdir(),'codex-lc-unit-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
