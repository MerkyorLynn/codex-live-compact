import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

test('npm pack dry run includes hidden manifests, excludes private data and dependencies',
  {skip:!process.env.npm_execpath},()=>{
    const result=JSON.parse(execFileSync(process.execPath,['scripts/audit.mjs'],{encoding:'utf8'}))
    assert.equal(result.id,'codex-live-compact@0.2.2')
    assert.ok(result.entryCount>0)
    assert.ok(result.integrity.startsWith('sha512-'))
  })
