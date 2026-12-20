// SOURCE/FIXTURE: history read routing has a capability-free production owner.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { checkHistoryView } from './history_view_cases'
const path = new URL('../../hooks/history-view.ts', import.meta.url)
const source = readFileSync(path, 'utf8')
const native = readFileSync(new URL('../../hooks/ledger-store.ts', import.meta.url), 'utf8')
assert.doesNotMatch(source, /claude-code|EngineInterface|\$\.|atom\(|crypto\.|Date\.now|process\.run/)
const tree = ts.createSourceFile('history-view.ts', source, ts.ScriptTarget.Latest, true)
const arrows = tree.statements.flatMap(s => ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [])
const fn = arrows.find(d => d.name.getText(tree) === 'readHistoryView')?.initializer
assert.ok(fn && ts.isArrowFunction(fn))
// The transport now supplies the body locally. Normalize those four uses
// so the original pin still detects any other change to read routing.
const body = fn.body.getText(tree)
assert.match(body, /const \{ response, body \} = readRun/)
assert.doesNotMatch(body, /response\.ledger_text/)
const formerTransport = body
  .replace('const { response, body } = readRun', 'const { response } = readRun')
  .replace("(body !== null && typeof body !== 'string')", "(response.ledger_text !== null && typeof response.ledger_text !== 'string')")
  .replace('if (body === null)', 'if (response.ledger_text === null)')
  .replace('JSON.parse(body)', 'JSON.parse(response.ledger_text)')
assert.equal(createHash('sha256').update(formerTransport).digest('hex'), '757a6fa00bdf3aaa99c97010f8715501e20ca425c82c6039bf473c78f0a36eb8', 'only the local body transport changes read routing')
assert.ok(native.includes("readHistoryView({ read: (store, id) => runHistory($, 'read', { v: 3, op: 'read', store, session_id: id }), legacy: key => $.store.get(key) }, store, id)"), 'native adapter preserves exact read request and store lookup')
const { readHistoryView } = await import('../../hooks/history-view')
await checkHistoryView(readHistoryView)
console.log('history read ownership, exact body and routing cases pass (FIXTURE)')
