// SOURCE/FIXTURE: read-only frame ownership, native pins and pure tree checks.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { W, checkFrame, loadTreeModule, assertPaneNative } from './pane_frame_cases'

const owner = resolve(W, 'track/hooks/pane-root-view.tsx')
// TRACK-46 slice 11 (2026-11-09, Ohad's standing approval): the pane and transcript UI handler bodies
// moved to ui-render.tsx, a native adapter file; the pane drawing is checked there.
const ui = readFileSync(resolve(W, 'track/hooks/ui-render.tsx'), 'utf8')
// 2026-11-10 (Ohad: no expand control, rows show up to three lines; titles over 90 characters
// are refused; re-pointing with Codex review): earlier bytes stay proven at 2fff299.
// 2026-12-02 (Ohad: task tree and folding, /sidekick; re-pointed for refuter review): the steps row-map arrow
// now draws a task header before its steps and indents them; was 9ed415fa…9f1f.
// 2026-12-02 (Ohad: task step numbers S7.1, /sidekick; re-pointed for refuter review): the steps row-map arrow
// takes each row's label from the numbered rows (S<n>, S<n>.<k>) and the header gets its number and width; was e7e76989…1966.
assertPaneNative(ui, 'd7d533ce8aff2bd2616fc170b6f4e640016ee144549cf93f6b0ae0817e66327f', 'f4b626ee6e7ef8ad7038e7001468bf25dad955e8a7f845ab10dcbfe521d03e4b')
const source = readFileSync(owner, 'utf8')
const syntax = ts.createSourceFile('pane-root-view.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const code = ts.createPrinter({ removeComments: true }).printFile(syntax)
assert.doesNotMatch(code, /claude-code|from ['"]\.\/register|\b(?:EngineInterface|Runtime|atom|memberOf|read|update|async|ledger|persistence|clock|process)\b|\$(?!\{)/)
checkFrame(loadTreeModule(source))
console.log('frame tree, original control pins, callbacks and native ownership pass (SOURCE/FIXTURE)')
