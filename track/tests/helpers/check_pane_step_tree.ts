// SOURCE/FIXTURE: the pure display-row model of task groups (2026-12-02, Ohad: task tree and folding).
// Visible steps and the fold choices in, header and step rows out; no native access.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Step } from '../../types'
import { visibleSteps } from '../../hooks/steps'

const source = readFileSync(new URL('../../hooks/pane-step-tree.ts', import.meta.url), 'utf8')
assert.doesNotMatch(source, /claude-code|from ['"]\.\/register|\b(?:EngineInterface|Runtime|atom|memberOf|update|Date|crypto|process)\b|\$(?!\{)/, 'the tree model is pure')
const { stepTreeRows, isTaskRow, foldKey } = await import('../../hooks/pane-step-tree')
type Row = ReturnType<typeof stepTreeRows>[number]

const step = (n: number, status: Step['status'], extra: Partial<Step> = {}): Step => ({ id: `plan:${n}`, source: 'plan', subject: `step ${n}`, status, ...extra })
const member = (n: number, status: Step['status'], group = 'g1', extra: Partial<Step> = {}): Step =>
  step(n, status, { group, groupTitle: `Task ${group}`, ...extra })
const ids = (rows: Row[]): string[] => rows.map(row => isTaskRow(row) ? `task:${row.group}` : row.id)
const headerOf = (rows: Row[], group = 'g1') => {
  const found = rows.find(row => isTaskRow(row) && row.group === group)
  assert.ok(found !== undefined && isTaskRow(found), `a header row for ${group}`)
  return found
}
// A fold choice is keyed by group id and title (R4), so a later task that reuses an id starts with the default.
const fold = (folded: boolean, group = 'g1', title = `Task ${group}`) => ({ [foldKey(group, title)]: folded })
const OPEN = fold(false)

// D5: the derived status, each mix, with the precedence completed > in_progress > waiting > paused > pending.
const mixes: Array<[Step['status'][], Step['status']]> = [
  [['completed', 'completed'], 'completed'],
  [['completed', 'in_progress', 'pending'], 'in_progress'],
  [['in_progress', 'waiting', 'paused'], 'in_progress'],
  [['completed', 'waiting', 'pending', 'paused'], 'waiting'],
  [['completed', 'paused', 'pending'], 'paused'],
  [['completed', 'pending'], 'pending'],
  [['pending', 'pending'], 'pending'],
]
for (const [statuses, derived] of mixes) {
  const rows = stepTreeRows(statuses.map((status, i) => member(i + 1, status)), OPEN)
  assert.equal(headerOf(rows).status, derived, `${statuses.join('+')} derives ${derived}`)
}

// D6: the header sits right before the group's first visible member; ungrouped rows are the very same objects.
{
  const a = step(1, 'completed'), m1 = member(2, 'in_progress'), m2 = member(3, 'pending'), b = step(4, 'pending')
  const rows = stepTreeRows([a, m1, m2, b], {})
  assert.deepEqual(ids(rows), ['plan:1', 'task:g1', 'plan:2', 'plan:3', 'plan:4'])
  assert.equal(rows[0], a)
  assert.equal(rows[2], m1)
  assert.equal(rows[4], b)
  const header = headerOf(rows)
  assert.deepEqual({ ...header, spanMs: undefined }, { kind: 'task', group: 'g1', title: 'Task g1', status: 'in_progress', done: 0, total: 2, folded: false, spanMs: undefined })
}
// Done over total counts the visible members only.
{
  const header = headerOf(stepTreeRows([member(1, 'completed'), member(2, 'completed'), member(3, 'pending')], {}))
  assert.deepEqual([header.done, header.total], [2, 3])
}
// A member apart from its group (after a reorder) stays where it stands; nothing is regrouped or moved.
{
  const rows = stepTreeRows([member(1, 'pending'), step(2, 'pending'), member(3, 'pending')], {})
  assert.deepEqual(ids(rows), ['task:g1', 'plan:1', 'plan:2', 'plan:3'])
}
// Two groups each get their own header before their own first member.
{
  const rows = stepTreeRows([member(1, 'pending', 'g1'), member(2, 'pending', 'g2'), member(3, 'pending', 'g1')], {})
  assert.deepEqual(ids(rows), ['task:g1', 'plan:1', 'task:g2', 'plan:2', 'plan:3'])
  assert.equal(headerOf(rows, 'g2').title, 'Task g2')
}
// Ungrouped steps: the rows are the steps, unchanged.
{
  const plain = [step(1, 'completed'), step(2, 'in_progress'), step(3, 'pending')]
  assert.deepEqual(stepTreeRows(plain, {}), plain)
  assert.deepEqual(stepTreeRows([], {}), [])
}

// D7: a group whose members are all completed folds to its header by default, wherever its members sit.
{
  const done = [member(1, 'completed'), member(2, 'completed')]
  const rows = stepTreeRows(done, {})
  assert.deepEqual(ids(rows), ['task:g1'])
  assert.equal(headerOf(rows).folded, true)
  const apart = stepTreeRows([member(1, 'completed'), step(2, 'pending'), member(3, 'completed')], {})
  assert.deepEqual(ids(apart), ['task:g1', 'plan:2'])
  // The person's choice wins over the default, both ways, and is keyed by group id and title.
  const expanded = stepTreeRows(done, OPEN)
  assert.deepEqual(ids(expanded), ['task:g1', 'plan:1', 'plan:2'])
  assert.equal(headerOf(expanded).folded, false)
  assert.deepEqual(ids(stepTreeRows(done, fold(true))), ['task:g1'])
  assert.deepEqual(ids(stepTreeRows(done, fold(false, 'g2', 'Task g1'))), ['task:g1'], 'another group id does not expand this one')
  assert.deepEqual(ids(stepTreeRows(done, fold(false, 'g1', 'An earlier task'))), ['task:g1'], 'the same id under another title does not expand this one')
}
// An unfinished member keeps the group expanded by default; the person can fold it.
{
  const open = [member(1, 'completed'), member(2, 'in_progress')]
  assert.deepEqual(ids(stepTreeRows(open, {})), ['task:g1', 'plan:1', 'plan:2'])
  const folded = stepTreeRows(open, fold(true))
  assert.deepEqual(ids(folded), ['task:g1'])
  assert.equal(headerOf(folded).folded, true)
  assert.equal(headerOf(folded).status, 'in_progress')
}

// D7 clock: from the earliest start to the latest end when every member has both, else none.
{
  const timed = [member(1, 'completed', 'g1', { startedAt: 1000, endedAt: 5000 }), member(2, 'completed', 'g1', { startedAt: 3000, endedAt: 9000 })]
  assert.equal(headerOf(stepTreeRows(timed, {})).spanMs, 8000)
  const noEnd = [timed[0]!, member(2, 'in_progress', 'g1', { startedAt: 3000 })]
  assert.equal(headerOf(stepTreeRows(noEnd, {})).spanMs, undefined)
  const noStart = [timed[0]!, member(2, 'completed', 'g1', { endedAt: 9000 })]
  assert.equal(headerOf(stepTreeRows(noStart, {})).spanMs, undefined)
}

// D8: the caller passes visible steps; a group with no visible member has no header, and a cleared member is not counted.
{
  const cleared = member(1, 'completed', 'g1', { cleared: true })
  const rows = stepTreeRows(visibleSteps([cleared, step(2, 'pending')]), {})
  assert.deepEqual(ids(rows), ['plan:2'])
  const partial = stepTreeRows(visibleSteps([cleared, member(3, 'pending')]), {})
  const header = headerOf(partial)
  assert.deepEqual([header.done, header.total], [0, 1])
  assert.deepEqual(ids(partial), ['task:g1', 'plan:3'])
}
console.log('pane-step-tree: derived status, header placement, folding, span clock and visibility rules pass (SOURCE/FIXTURE)')
