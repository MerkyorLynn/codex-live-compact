import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { temp } from '../scripts/helpers.js'
import { vault } from '../src/shadow.js'
import { preview } from '../src/preview.js'
import { fieldSpan, jsonWindows, rawField } from '../src/json-spans.js'

const numbers='"n":9007199254740993, "decimal":0.123456789012345678901, "n":1e400, "negative":-0'
const record='{'+numbers+',"escaped":"} ] \\" \\\\ 🙂"}'
const big='"'+'q'.repeat(65536)+'"'
test('JSON and NDJSON samples preserve the verbatim number lexemes and duplicate keys',()=>{
  for (const text of [
    '['+record+','+big+','+record+']',
    '{"first":'+record+',"padding":'+big+',"last":'+record+'}',
    record+'\n{"padding":'+big+'}\n'+record+'\n'
  ]) {
    const sample=preview(text,'test',Buffer.byteLength(text))
    assert.equal(sample.split(numbers).length,3)
    assert.ok(sample.includes(record))
    assert.doesNotMatch(sample,/9007199254740992|0\.12345678901234568|"n":null/)
    assert.ok(sample.length<4096)
    assert.doesNotMatch(sample,/[\uD800-\uDFFF]/u)
  }
})
test('all interior token offsets omit the entire token from both edges',()=>{
  for (const token of ['9007199254740993','0.123456789012345678901','-0','1e+400','true','false','null',
    '"x🙂\\u1234\\"}\\\\y"']) {
    const text='[ '+token+' ]'
    JSON.parse(text)
    for (let n=1;n<token.length;n++) {
      assert.deepEqual(jsonWindows(text,[{start:0,end:n+2},{start:n+2,end:text.length}]),['[ ',' ]'])
    }
  }
  const prefix='{"padding":"'+'a'.repeat(1431)+'","n":'
  const text=prefix+'9007199254740993,"rest":'+big+'}'
  assert.ok(prefix.length<1450 && prefix.length+16>1450)
  assert.ok(preview(text,'id',text.length).includes(prefix+'\n'))
})
test('surrogate-safe diagnostics and recall hints use valid physical lines',()=>{
  const text='a'+'🙂'.repeat(7000)+' error '+'🙂'.repeat(8000)
  const sample=preview(text,'target',Buffer.byteLength(text),1,'🙂'.repeat(350)+'a')
  assert.doesNotMatch(sample,/[\uD800-\uDFFF]/u)
  assert.match(sample,/"target":"target#L1","column":0/)
  for (const n of [2,20,30,31,75,149,150,200]) {
    const hint=preview('record\n'.repeat(n),'target',7*n).match(/#L(\d+)-L(\d+)/)
    assert.ok(+hint[1]>=1 && +hint[1]<=+hint[2] && +hint[2]<=n)
  }
})
test('hook stdin archives the last top-level tool_response verbatim, including escaped keys',t=>{
  const home=temp(t)
  const value='{  "rows": [ '+record+', '+big+' ], '+numbers+' }'
  const input='{"hook_event_name":"PostToolUse","session_id":"test","tool_name":"mcp__test",'+
    '"tool_response": {"fake":1},"tool_input":{"tool_response":false},'+
    '"tool_\\u0072esponse" : \n '+value+' , "tail":{"tool_response": []}}'
  assert.equal(rawField(input,'tool_response'),value)
  assert.equal(fieldSpan(input,'missing'),undefined)
  const p=spawnSync(process.execPath,['src/index.js',home],{input,encoding:'utf8'})
  assert.equal(p.status,0,p.stderr)
  assert.deepEqual(JSON.parse(p.stdout),{})
  const store=vault(home,'test')
  const [meta]=store.list()
  assert.equal(meta.bytes,Buffer.byteLength(value))
  assert.ok(store.get(meta.target).body.equals(Buffer.from(value)))
})

test('small JSON samples keep complete values and verbatim keys, including scalar NDJSON',()=>{
  for (const text of [record,'['+record+']',record+'\n'+record,'1e400\n-0\n9007199254740993']) {
    const sample=preview(text,'test',Buffer.byteLength(text))
    assert.ok(sample.includes(text))
    if (text.includes('"n"')) assert.ok(sample.includes('keys "n"'))
  }
  const escaped='{"\\u006e":1,"n":2,"\\udfff":3}'
  const sample=preview(escaped,'test',escaped.length)
  assert.match(sample,/keys "\\u006e", "n", "\\udfff"/)
  assert.doesNotMatch(sample,/[\uD800-\uDFFF]/u)
})
