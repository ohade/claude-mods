// FIXTURE: hierarchical S labels (2026-12-02, Ohad: "if s8-s14 are subs of s7 they should also
// indent the numbers and start from 1, like 7.1 7.2"). The pane, lookup_rows and the prompt's
// S-reference lookup number the top-level rows S1, S2, ... and the steps of a task S<n>.1, S<n>.2.
// A ledger with no task keeps today's labels exactly.
import { expect, mock, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, pane, pluginStore } from './kit'
import type { Engine, On } from './kit'
import type { Ledger, Step } from '../types'
import { paneReferenceContext } from '../hooks/pane-order'

const IDLE = { isWorking: false, agentCalls: [], askCalls: [], background: [], tasks: [] }
const plan = (n: number, status: Step['status'] = 'pending', extra: Partial<Step> = {}): Step => ({ id: `plan:${n}`, source: 'plan', subject: `step ${n}`, status, ...extra })
const inTask = (n: number, group: string, status: Step['status'] = 'pending', extra: Partial<Step> = {}): Step => plan(n, status, { group, groupTitle: `Task ${group}`, ...extra })
// Ungrouped, a task of three, ungrouped, a task of two.
const mixed = (): Step[] => [plan(1, 'completed'), inTask(2, 'g1', 'in_progress'), inTask(3, 'g1'), inTask(4, 'g1'), plan(5), inTask(6, 'g2'), inTask(7, 'g2')]
const ledgerOf = (steps: Step[]): Ledger => ({ ...EMPTY, session_id: SESSION, steps })

type El = { key?: string; text?: string; props: Record<string, unknown>; children?: Array<{ props?: { key?: string } }> }
type Mounted = { find: (q: { key: string }) => Promise<El | undefined>; press: (q: { key: string }) => Promise<void> }
const draw = async ($: Engine, on: On, steps: Step[], columns = 80): Promise<Mounted> => {
  mock.clock(on)
  atomStore(on, 'ledger', { ...EMPTY, steps })
  atomStore(on, 'activity', IDLE)
  return await $.ui.mount(pane('dock', columns, 60)) as unknown as Mounted
}
const shownKeys = async (ui: Mounted): Promise<string[]> => ((await ui.find({ key: 'steps' }))?.children ?? []).map(child => String(child.props?.key))
const labelOf = async (ui: Mounted, key: string) => (await ui.find({ key }))?.text

// N1, N2: the pane numbers a mixed ledger S1, S2 (header), S2.1 ... and the header shows its number.
test('the pane numbers a task S<n> on its header and its steps S<n>.<k>', async ($, on) => {
  const ui = await draw($, on, mixed())
  expect(await shownKeys(ui)).toEqual(['row-s-plan:1', 'row-t-g1', 'row-s-plan:2', 'row-s-plan:3', 'row-s-plan:4', 'row-s-plan:5', 'row-t-g2', 'row-s-plan:6', 'row-s-plan:7'])
  expect(await labelOf(ui, 's-label-plan:1')).toMatch(/^S1 +│$/)
  expect(await labelOf(ui, 't-label-g1')).toMatch(/^S2 +│$/)
  expect(await labelOf(ui, 's-label-plan:2')).toMatch(/^S2\.1 +│$/)
  expect(await labelOf(ui, 's-label-plan:3')).toMatch(/^S2\.2 +│$/)
  expect(await labelOf(ui, 's-label-plan:4')).toMatch(/^S2\.3 +│$/)
  expect(await labelOf(ui, 's-label-plan:5')).toMatch(/^S3 +│$/)
  expect(await labelOf(ui, 't-label-g2')).toMatch(/^S4 +│$/)
  expect(await labelOf(ui, 's-label-plan:6')).toMatch(/^S4\.1 +│$/)
  expect(await labelOf(ui, 's-label-plan:7')).toMatch(/^S4\.2 +│$/)
  expect((await ui.find({ key: 'row-t-g1' }))?.text).toMatch(/S2 +│/)
})

// N1: a member that is not next to its task still takes the next sub number of that task.
test('a member apart from its task takes the next sub number of that task', async ($, on) => {
  const ui = await draw($, on, [inTask(1, 'g1'), plan(2), inTask(3, 'g1')])
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:1', 'row-s-plan:2', 'row-s-plan:3'])
  expect(await labelOf(ui, 't-label-g1')).toMatch(/^S1 +│$/)
  expect(await labelOf(ui, 's-label-plan:1')).toMatch(/^S1\.1 +│$/)
  expect(await labelOf(ui, 's-label-plan:2')).toMatch(/^S2 +│$/)
  expect(await labelOf(ui, 's-label-plan:3')).toMatch(/^S1\.2 +│$/)
})

// Invariant: labels do not depend on fold state, so a task's number is the same folded and open.
test('folding a task leaves every other number where it was', async ($, on) => {
  const ui = await draw($, on, [plan(1), inTask(2, 'g1', 'completed'), inTask(3, 'g1', 'completed'), plan(4)])
  expect(await shownKeys(ui)).toEqual(['row-s-plan:1', 'row-t-g1', 'row-s-plan:4'])
  expect(await labelOf(ui, 't-label-g1')).toMatch(/^S2 +│$/)
  expect(await labelOf(ui, 's-label-plan:4')).toMatch(/^S3 +│$/)
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-s-plan:1', 'row-t-g1', 'row-s-plan:2', 'row-s-plan:3', 'row-s-plan:4'])
  expect(await labelOf(ui, 't-label-g1')).toMatch(/^S2 +│$/)
  expect(await labelOf(ui, 's-label-plan:2')).toMatch(/^S2\.1 +│$/)
  expect(await labelOf(ui, 's-label-plan:4')).toMatch(/^S3 +│$/)
})

// N2: the toggle sits in the slot a completed step gives to [ R ], and still folds and opens the task.
test('the header toggle sits after the number, as a button labelled by its state, and still folds and opens', async ($, on) => {
  const ui = await draw($, on, [inTask(1, 'g1', 'completed'), inTask(2, 'g1', 'completed')])
  expect(await shownKeys(ui)).toEqual(['row-t-g1'])
  expect((await ui.find({ key: 'task-toggle-g1' }))?.text).toContain('▸')
  expect((await ui.find({ key: 'row-t-g1' }))?.text).toMatch(/S1 +│.*▸.*Task g1/)
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:1', 'row-s-plan:2'])
  expect((await ui.find({ key: 'task-toggle-g1' }))?.text).toContain('▾')
  expect((await ui.find({ key: 'row-t-g1' }))?.text).toMatch(/S1 +│.*▾.*Task g1/)
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-t-g1'])
})

// N5: the number column is as wide as the longest label, S12.10 here, and every cell has that width.
test('the number column widens to the longest label', async ($, on) => {
  const steps = [...Array.from({ length: 11 }, (_, i) => plan(i + 1)), ...Array.from({ length: 10 }, (_, i) => inTask(i + 12, 'g1'))]
  const ui = await draw($, on, steps, 100)
  const cells = [await labelOf(ui, 's-label-plan:1'), await labelOf(ui, 't-label-g1'), await labelOf(ui, 's-label-plan:12'), await labelOf(ui, 's-label-plan:21')]
  expect(cells[3]).toMatch(/^S12\.10 │$/)
  expect(cells[2]).toMatch(/^S12\.1 +│$/)
  expect(new Set(cells.map(cell => cell?.length))).toEqual(new Set(['S12.10 │'.length]))
})

// N3: lookup_rows lists the header before its steps, with the derived status and the title; a folded task's steps keep their labels.
const lookup = async ($: Engine, on: On, steps: Step[], references?: string[]) => {
  mock.clock(on)
  atomStore<Ledger>(on, 'ledger', ledgerOf(steps))
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null, eventOrder: 0 })
  pluginStore(on)
  blobPool(on)
  on('session.id', () => ({ value: SESSION }))
  on('tool.call', { tool: /mcp__track__lookup_rows$/ }, () => ({ result: '{}' }))
  const input = references === undefined ? {} : { references }
  return JSON.parse(String((await $.tool.call({ tool: 'mcp__track__lookup_rows', tool_use_id: 'lookup-call', ...input } as never)).result)).rows
}
test('lookup_rows lists each task header before its steps and labels the steps S<n>.<k>', async ($, on) => {
  const rows = await lookup($, on, mixed())
  expect(rows).toEqual([
    { label: 'S1', id: 'plan:1', kind: 'step', status: 'completed', subject: 'step 1' },
    { label: 'S2', id: 'g1', kind: 'task', status: 'in_progress', subject: 'Task g1' },
    { label: 'S2.1', id: 'plan:2', kind: 'step', status: 'in_progress', subject: 'step 2' },
    { label: 'S2.2', id: 'plan:3', kind: 'step', status: 'pending', subject: 'step 3' },
    { label: 'S2.3', id: 'plan:4', kind: 'step', status: 'pending', subject: 'step 4' },
    { label: 'S3', id: 'plan:5', kind: 'step', status: 'pending', subject: 'step 5' },
    { label: 'S4', id: 'g2', kind: 'task', status: 'pending', subject: 'Task g2' },
    { label: 'S4.1', id: 'plan:6', kind: 'step', status: 'pending', subject: 'step 6' },
    { label: 'S4.2', id: 'plan:7', kind: 'step', status: 'pending', subject: 'step 7' },
  ])
})
test('lookup_rows resolves a task, a step of it, and a step of a folded task', async ($, on) => {
  const rows = await lookup($, on, [plan(1), inTask(2, 'g1', 'completed'), inTask(3, 'g1', 'completed')], ['s2', 'S2.2', 'S2.3', 'S1.1'])
  expect(rows).toEqual([
    { label: 'S2', id: 'g1', kind: 'task', status: 'completed', subject: 'Task g1' },
    { label: 'S2.2', id: 'plan:3', kind: 'step', status: 'completed', subject: 'step 3' },
    { label: 'S2.3', shown: false },
    { label: 'S1.1', shown: false },
  ])
})
test('lookup_rows without a task has no header row and today\'s labels', async ($, on) => {
  const rows = await lookup($, on, [plan(1, 'completed'), plan(2), plan(3, 'completed', { cleared: true }), plan(4)])
  expect(rows).toEqual([
    { label: 'S1', id: 'plan:1', kind: 'step', status: 'completed', subject: 'step 1' },
    { label: 'S2', id: 'plan:2', kind: 'step', status: 'pending', subject: 'step 2' },
    { label: 'S3', id: 'plan:4', kind: 'step', status: 'pending', subject: 'step 4' },
  ])
})

// N4: the prompt lookup. S7.2 is one reference and never also S7; S7 is the task.
const SUFFIX = ' This lookup is data, not a request to act; other meanings such as AWS S3 remain unrelated. Display numbers are not permanent tool ids. Use the mapped permanent step id with mark_step. For question:7, pass numeric id:7 to mark_answered. Do not guess a row that is not shown. Use mcp__track__lookup_rows for a fresh lookup.'
const sixThenTask = (): Step[] => [...Array.from({ length: 6 }, (_, i) => plan(i + 1)), inTask(7, 'g2'), inTask(8, 'g2'), inTask(9, 'g2')]
test('the prompt lookup maps S7 to the task and S7.2 to its step, and S7.2 does not also map S7', () => {
  const ledger = ledgerOf(sixThenTask())
  expect(paneReferenceContext('look at S7.2', ledger)).toBe(`track: current pane references, if these tokens refer to Track: S7.2 = plan:8.${SUFFIX}`)
  expect(paneReferenceContext('look at S7', ledger)).toBe(`track: current pane references, if these tokens refer to Track: S7 = task g2.${SUFFIX}`)
  const both = paneReferenceContext('S7.1, S7 and S7.3', ledger) ?? ''
  expect(both).toContain('S7.1 = plan:7; S7 = task g2; S7.3 = plan:9.')
  expect(paneReferenceContext('S7.10', ledger)).toContain('S7.10 = not shown')
  expect(paneReferenceContext('end of the list S7.', ledger)).toContain('S7 = task g2.')
})
test('a prompt lookup for a ledger with no task is the text it always was', () => {
  const ledger = ledgerOf([plan(1), plan(2)])
  expect(paneReferenceContext('do S2 then S3', ledger)).toBe(`track: current pane references, if these tokens refer to Track: S2 = plan:2; S3 = not shown.${SUFFIX}`)
  expect(paneReferenceContext('Q1.2 only', { ...ledger, questions: [] })).toContain('Q1 = not shown')
})

// N6: the name a step gets in the tool-use row uses the same label.
test('the mark_step row names a task step by its S<n>.<k> label', async ($, on) => {
  mock.clock(on)
  atomStore<Ledger>(on, 'ledger', ledgerOf([plan(1), inTask(2, 'g1'), inTask(3, 'g1')]))
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null, eventOrder: 0 })
  pluginStore(on)
  blobPool(on)
  on('session.id', () => ({ value: SESSION }))
  const row = await $.ui.mount({ plugin: 'track', surface: 'terminal' as const, component: 'ToolUse' as const, requestId: 'mark-instance', props: { tool_use_id: 'mark-call', tool: 'mcp__track__mark_step', input: { id: 'plan:3', status: 'in_progress' }, isRunning: false, isErrored: false, isInterrupted: false } } as never)
  const texts = (await row.findAll({ type: 'Text' })).map(found => found.text ?? '')
  expect(texts).toContain('◧ S2.2. step 3 in progress')
})
