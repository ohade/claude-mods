// SOURCE/FIXTURE: hierarchical S labels of task rows (2026-12-02, Ohad: "if s8-s14 are subs of s7
// they should also indent the numbers and start from 1, like 7.1 7.2"). The visible steps in,
// the numbered rows out: the pane, lookup_rows and the prompt lookup all take their labels from here.
import assert from 'node:assert/strict'
import type { Step } from '../../types'
import { visibleSteps } from '../../hooks/steps'
import { isTaskRow, numberedRows } from '../../hooks/pane-step-tree'

const step = (n: number, group?: string, status: Step['status'] = 'pending', extra: Partial<Step> = {}): Step =>
  ({ id: `plan:${n}`, source: 'plan', subject: `step ${n}`, status, ...(group === undefined ? {} : { group, groupTitle: `Task ${group}` }), ...extra })
const shape = (steps: Step[]): string[] => numberedRows(steps).map(({ label, row }) => `${label}=${isTaskRow(row) ? `task:${row.group}` : row.id}`)

// N1: an ungrouped step takes the next number; the first member of a task opens the task's number,
// each later member gets the next sub number, from 1.
assert.deepEqual(shape([step(1), step(2, 'g1'), step(3, 'g1'), step(4, 'g1'), step(5), step(6, 'g2'), step(7, 'g2')]), [
  'S1=plan:1',
  'S2=task:g1', 'S2.1=plan:2', 'S2.2=plan:3', 'S2.3=plan:4',
  'S3=plan:5',
  'S4=task:g2', 'S4.1=plan:6', 'S4.2=plan:7',
], 'mixed ledger: ungrouped, task of 3, ungrouped, task of 2')

// N1: a member apart from its task still takes the next sub number of that task, wherever it stands.
assert.deepEqual(shape([step(1, 'g1'), step(2), step(3, 'g1')]), ['S1=task:g1', 'S1.1=plan:1', 'S2=plan:2', 'S1.2=plan:3'], 'non-contiguous member')
assert.deepEqual(shape([step(1, 'g1'), step(2, 'g2'), step(3, 'g1')]), ['S1=task:g1', 'S1.1=plan:1', 'S2=task:g2', 'S2.1=plan:2', 'S1.2=plan:3'], 'two tasks interleaved')

// Without a task the labels are the flat ones and every row is the step itself.
{
  const plain = [step(1, undefined, 'completed'), step(2), step(3)]
  const rows = numberedRows(plain)
  assert.deepEqual(rows.map(r => r.label), ['S1', 'S2', 'S3'])
  rows.forEach((r, i) => assert.equal(r.row, plain[i]))
  assert.deepEqual(numberedRows([]), [])
}

// N3: the header row carries the derived status and the title; it is not a stored step.
{
  const rows = numberedRows([step(1, 'g1', 'completed'), step(2, 'g1', 'in_progress')])
  const header = rows[0]!.row
  assert.ok(isTaskRow(header))
  assert.deepEqual([header.group, header.title, header.status, header.done, header.total], ['g1', 'Task g1', 'in_progress', 1, 2])
}

// Labels come from the visible steps only: a cleared first member does not hold the task's number,
// and a task with no visible member has no header.
{
  const cleared = step(1, 'g1', 'completed', { cleared: true })
  assert.deepEqual(shape(visibleSteps([cleared, step(2, 'g1'), step(3, 'g1'), step(4)])), ['S1=task:g1', 'S1.1=plan:2', 'S1.2=plan:3', 'S2=plan:4'])
  assert.deepEqual(shape(visibleSteps([cleared, step(2)])), ['S1=plan:2'])
}

// Two-digit tops and subs keep counting (the column width follows the longest label).
{
  const many = [...Array.from({ length: 11 }, (_, i) => step(i + 1)), ...Array.from({ length: 10 }, (_, i) => step(i + 12, 'g1'))]
  const labels = numberedRows(many).map(r => r.label)
  assert.equal(labels[11], 'S12')
  assert.equal(labels.at(-1), 'S12.10')
  assert.equal(Math.max(...labels.map(l => l.length)), 6)
}
console.log('pane-step-tree labels: top-level numbers, S<n>.<k> sub numbers, interleaving, visibility pass (SOURCE/FIXTURE)')
