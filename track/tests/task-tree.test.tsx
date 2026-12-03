// FIXTURE: task groups (2026-12-02, Ohad: "if I gave claude 5 tasks and it broke it to 6 steps each,
// display as a tree, and compact the completed ones"). track_steps registers steps under a named task,
// the pane draws each task as a header over its indented steps, and a task whose steps are all done
// folds to its header. Real handlers and pane in memory; steps without a task must not change.
import { expect, mock, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, pane, pluginStore } from './kit'
import type { Engine, On } from './kit'
import type { Ledger, Pending, Step } from '../types'

const OLD = '11111111-2222-4333-8444-555555555555'
const TRACK_STEPS = 'mcp__track__track_steps'
const IDLE = { isWorking: false, agentCalls: [], askCalls: [], background: [], tasks: [] }
const call = ($: Engine, input: Record<string, unknown>) => $.tool.call({ tool: TRACK_STEPS, tool_use_id: `call-${Math.random()}`, ...input } as never)

const plan = (n: number, status: Step['status'] = 'pending', extra: Partial<Step> = {}): Step => ({ id: `plan:${n}`, source: 'plan', subject: `step ${n}`, status, ...extra })
const inTask = (n: number, group: string, title: string, status: Step['status'] = 'pending', extra: Partial<Step> = {}): Step => plan(n, status, { group, groupTitle: title, ...extra })

const prepare = (on: On, steps: Step[], options: { holdReads?: number } = {}) => {
  mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, steps }, options)
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null, eventOrder: 1 })
  atomStore(on, 'activity', IDLE)
  atomStore(on, 'scroll', { questions: null, steps: null })
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/config' })
  pluginStore(on)
  blobPool(on)
  on('session.id', () => ({ value: SESSION }))
  on('ui.log', () => ({ value: undefined }))

  return ledger
}
const order = (l: { value: Ledger }) => l.value.steps.map(s => s.id)
const groupOf = (l: { value: Ledger }, id: string) => l.value.steps.find(s => s.id === id)?.group

// D1, D4, D9: a task call makes one new group, g1, and every member carries its id and title.
test('task registers its steps as group g1 with the title on every member and names the group in the result', async ($, on) => {
  const ledger = prepare(on, [])
  const result = await call($, { steps: ['Parse input', 'Write output'], task: 'Build the converter' })
  expect(result.deny).toBeUndefined()
  expect(ledger.value.steps.map(s => [s.id, s.group, s.groupTitle])).toEqual([
    ['plan:1', 'g1', 'Build the converter'],
    ['plan:2', 'g1', 'Build the converter'],
  ])
  expect(result.result).toBe('Task g1 "Build the converter": plan:1 Parse input; plan:2 Write output. Mark each with mcp__track__mark_step as you go.')
})

// D3, D4: a second task appends beside unfinished steps (a plain call would be refused) and takes g2.
test('a second task is appended while the first still has unfinished steps, and takes g2', async ($, on) => {
  const ledger = prepare(on, [inTask(1, 'g1', 'First task', 'in_progress'), inTask(2, 'g1', 'First task')])
  const result = await call($, { steps: ['Third', 'Fourth'], task: 'Second task' })
  expect(String(result.result)).toContain('Task g2 "Second task": plan:3 Third; plan:4 Fourth.')
  expect(ledger.value.steps.map(s => [s.id, s.group, s.status])).toEqual([
    ['plan:1', 'g1', 'in_progress'], ['plan:2', 'g1', 'pending'], ['plan:3', 'g2', 'pending'], ['plan:4', 'g2', 'pending'],
  ])
})

// D3: with no after, a task appends after the last plan row, even when a task step sits later in the ledger.
test('task without after appends at the end like after:last', async ($, on) => {
  const ledger = prepare(on, [plan(1, 'in_progress'), { id: 'task:7', source: 'task', subject: 'Native task', status: 'pending', taskId: '7' }])
  await call($, { steps: ['Grouped'], task: 'Fresh task' })
  // after:last is the last plan row, so the new row follows plan:1 and precedes the native task.
  expect(order(ledger)).toEqual(['plan:1', 'plan:2', 'task:7'])
  expect(groupOf(ledger, 'plan:2')).toBe('g1')
})

// D2, D3: group joins an existing group; with no after the steps go right after the group's last member.
test('group joins an existing group, placed right after its last member', async ($, on) => {
  const ledger = prepare(on, [inTask(1, 'g1', 'Build the converter', 'completed'), inTask(2, 'g1', 'Build the converter', 'in_progress'), inTask(3, 'g2', 'Other work'), plan(4)])
  const result = await call($, { steps: ['Late addition'], group: 'g1' })
  expect(order(ledger)).toEqual(['plan:1', 'plan:2', 'plan:5', 'plan:3', 'plan:4'])
  expect(ledger.value.steps.find(s => s.id === 'plan:5')).toMatchObject({ group: 'g1', groupTitle: 'Build the converter', subject: 'Late addition', status: 'pending' })
  expect(result.result).toBe('Task g1 "Build the converter": plan:5 Late addition. Mark each with mcp__track__mark_step as you go.')
  expect(groupOf(ledger, 'plan:4')).toBeUndefined()
})

test('group with after: after decides the placement, the steps still join the group', async ($, on) => {
  const ledger = prepare(on, [inTask(1, 'g1', 'First task'), plan(2), plan(3)])
  await call($, { steps: ['Joined'], group: 'g1', after: 'plan:3' })
  expect(order(ledger)).toEqual(['plan:1', 'plan:2', 'plan:3', 'plan:4'])
  expect(groupOf(ledger, 'plan:4')).toBe('g1')
})

test('task with after: after decides the placement and the steps form a new group', async ($, on) => {
  const ledger = prepare(on, [inTask(1, 'g1', 'First task'), plan(2)])
  const result = await call($, { steps: ['Inserted'], task: 'Inserted task', after: 'plan:1' })
  expect(order(ledger)).toEqual(['plan:1', 'plan:3', 'plan:2'])
  expect(groupOf(ledger, 'plan:3')).toBe('g2')
  expect(String(result.result)).toContain('Task g2 "Inserted task": plan:3 Inserted.')
})

// D2: every refusal leaves the ledger as it was.
test('task and group together are refused and nothing changes', async ($, on) => {
  const rows = [inTask(1, 'g1', 'First task')]
  const ledger = prepare(on, rows)
  const result = await call($, { steps: ['More'], task: 'Another', group: 'g1' })
  expect(String(result.result ?? result.deny)).toContain('task')
  expect(String(result.result ?? result.deny)).toContain('group')
  expect(ledger.writes).toEqual([])
  expect(ledger.value.steps).toEqual(rows)
})

test('an unknown group is refused naming the known group ids, and nothing changes', async ($, on) => {
  const rows = [inTask(1, 'g1', 'First task'), inTask(2, 'g3', 'Third task')]
  const ledger = prepare(on, rows)
  const result = await call($, { steps: ['More'], group: 'g9' })
  const text = String(result.result ?? result.deny)
  expect(text).toContain('g9')
  expect(text).toContain('g1')
  expect(text).toContain('g3')
  expect(ledger.writes).toEqual([])
  expect(ledger.value.steps).toEqual(rows)
})

test('an unknown group with no groups at all is refused and writes nothing', async ($, on) => {
  const ledger = prepare(on, [plan(1)])
  const result = await call($, { steps: ['More'], group: 'g1' })
  expect(String(result.result ?? result.deny)).toContain('g1')
  expect(ledger.writes).toEqual([])
})

// D3: replace is for plain plan rows only.
for (const field of [{ task: 'Replacement task' }, { group: 'g1' }]) {
  test(`replace:true with ${Object.keys(field)[0]} is refused and nothing changes`, async ($, on) => {
    const rows = [inTask(1, 'g1', 'First task', 'completed')]
    const ledger = prepare(on, rows)
    const result = await call($, { steps: ['New'], replace: true, ...field })
    expect(String(result.result ?? result.deny)).toContain('replace')
    expect(ledger.writes).toEqual([])
    expect(ledger.value.steps).toEqual(rows)
  })
}

// D1: a task title is a step title.
test('a task title over 90 characters is refused before anything is saved', async ($, on) => {
  const ledger = prepare(on, [])
  const result = await call($, { steps: ['Short'], task: 'T'.repeat(91) })
  expect(String(result.deny)).toContain('task is 91 characters')
  expect(String(result.deny)).toContain('Nothing was saved')
  expect(ledger.writes).toEqual([])
})

// D4: the next number is above every stored group, cleared ones included.
test('a new group takes a number above every stored group, cleared groups included', async ($, on) => {
  const ledger = prepare(on, [inTask(1, 'g1', 'Old', 'completed', { cleared: true }), inTask(2, 'g4', 'Older', 'completed', { cleared: true }), plan(3, 'completed')])
  await call($, { steps: ['Fresh'], task: 'Fresh task' })
  expect(groupOf(ledger, 'plan:4')).toBe('g5')
})

test('two task calls in flight at once never share a group id or a step id', async ($, on) => {
  const ledger = prepare(on, [], { holdReads: 2 })
  await Promise.all([
    call($, { steps: ['a1', 'a2'], task: 'Task A' }),
    call($, { steps: ['b1', 'b2'], task: 'Task B' }),
  ])
  const groups = new Set(ledger.value.steps.map(s => s.group))
  expect([...groups].sort()).toEqual(['g1', 'g2'])
  expect(new Set(order(ledger)).size).toBe(4)
  for (const group of groups) {
    const titles = new Set(ledger.value.steps.filter(s => s.group === group).map(s => s.groupTitle))
    expect(titles.size).toBe(1)
  }
})

// Invariant: a call without task or group stores and answers exactly as before.
test('a call without task or group stores plain rows and keeps its sentence', async ($, on) => {
  const ledger = prepare(on, [])
  const result = await call($, { steps: ['One', 'Two'] })
  expect(result.result).toBe('Tracking 2 steps: plan:1 One; plan:2 Two. Mark each with mcp__track__mark_step as you go.')
  for (const row of ledger.value.steps) {
    expect('group' in row).toBe(false)
    expect('groupTitle' in row).toBe(false)
  }
  const inserted = await call($, { steps: ['Three'], after: 'plan:1' })
  expect(inserted.result).toBe('Inserted after plan:1: plan:3 Three. Mark each with mcp__track__mark_step as you go.')
})

// Invariant: labels are numbered over the visible steps in ledger order; a task header takes S<n> and its steps S<n>.<k>.
test('lookup_rows lists the task header and numbers its steps under the header', async ($, on) => {
  prepare(on, [plan(1, 'completed'), inTask(2, 'g1', 'Task one', 'in_progress'), inTask(3, 'g1', 'Task one'), plan(4)])
  on('tool.call', { tool: /mcp__track__lookup_rows$/ }, () => ({ result: '{}' }))
  const rows = JSON.parse(String((await $.tool.call({ tool: 'mcp__track__lookup_rows', tool_use_id: 'lookup-call' } as never)).result)).rows
  expect(rows.map((row: { label: string; id: string }) => [row.label, row.id])).toEqual([['S1', 'plan:1'], ['S2', 'g1'], ['S2.1', 'plan:2'], ['S2.2', 'plan:3'], ['S3', 'plan:4']])
})

// D11: the group fields travel through a checkpoint and a restore, copied as stored.
const receipt = (r: { result?: unknown }) => JSON.parse(typeof r.result === 'string' ? r.result : '{}')
const restorable = (on: On, steps: Step[]) => {
  mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, nextQuestionId: 2, session_id: OLD, steps })
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null, eventOrder: 0 })
  const store = pluginStore(on)
  let session = OLD
  on('session.id', () => ({ value: session }))
  on('ui.log', () => ({ value: undefined }))
  blobPool(on)
  return { ledger, store, setSession: (id: string) => { session = id } }
}
const checkpointOf = ($: Engine) => $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: OLD } as never)

test('restore_tracker into a second session keeps group and groupTitle, and the receipt matches', async ($, on) => {
  const { ledger, setSession } = restorable(on, [inTask(1, 'g2', 'Build the converter', 'completed', { startedAt: 10, endedAt: 20 }), inTask(2, 'g2', 'Build the converter', 'paused', { note: 'Peer is running' }), plan(3)])
  const expected = receipt(await checkpointOf($))
  expect(expected.ok).toBe(true)
  setSession(SESSION)
  ledger.value = { ...EMPTY } as Ledger
  const good = receipt(await $.tool.call({ tool: 'mcp__track__restore_tracker', from_session: OLD, expected_checkpoint: expected, tool_use_id: 'restore-groups' } as never))
  expect(good).toMatchObject({ ok: true, checksum: expected.checksum })
  expect(ledger.value.steps.map(s => [s.id, s.group, s.groupTitle])).toEqual([
    ['plan:1', 'g2', 'Build the converter'], ['plan:2', 'g2', 'Build the converter'], ['plan:3', undefined, undefined],
  ])
  expect('group' in ledger.value.steps[2]!).toBe(false)
})

test('a malformed group id or an untitled group is dropped when a ledger is loaded', async ($, on) => {
  const { ledger, setSession } = restorable(on, [inTask(1, 'g2', 'Kept', 'paused'), plan(2, 'paused', { group: 'x1', groupTitle: 'Bad id' }), plan(3, 'paused', { group: 'g3' }), plan(4, 'paused', { group: 'g04', groupTitle: 'Leading zero' })])
  await checkpointOf($)
  setSession(SESSION)
  ledger.value = { ...EMPTY } as Ledger
  await $.tool.call({ tool: 'mcp__track__restore_tracker', from_session: OLD, tool_use_id: 'restore-malformed' } as never)
  expect(ledger.value.steps.map(s => [s.id, s.group])).toEqual([['plan:1', 'g2'], ['plan:2', undefined], ['plan:3', undefined], ['plan:4', undefined]])
})

// Invariant: the checkpoint checksum of a ledger with no grouped step is the value the code gave before groups existed
// (computed once from checkpointValues on the 17998a7 tree for exactly this ledger).
const UNGROUPED_CHECKSUM = '3debe55fed483f7fe7531a8d1fd57f30816f13fc4be6a2e48bb70f4552319b60'
const ungrouped = (): Step[] => [
  plan(1, 'paused', { subject: 'Continue work', note: 'Peer is running', startedAt: 10 }),
  plan(2, 'completed', { subject: 'Ship it', startedAt: 20, endedAt: 90, sourceId: 'row-two' }),
  plan(3, 'completed', { subject: 'Hidden', cleared: true }),
]
test('the checkpoint checksum of an ungrouped ledger is unchanged, and a grouped one differs', async ($, on) => {
  const { ledger } = restorable(on, ungrouped())
  ledger.value = { ...ledger.value, questions: [{ id: 1, head: 'Which parser?', at: 1, turnId: 't1', status: 'answered', answerText: 'The streaming one', note: 'Saved note' }] }
  const plain = receipt(await checkpointOf($))
  expect(plain.checksum).toBe(UNGROUPED_CHECKSUM)
  ledger.value = { ...ledger.value, steps: ledger.value.steps.map(s => s.id === 'plan:2' ? { ...s, group: 'g1', groupTitle: 'Shipping' } : s) }
  const grouped = receipt(await checkpointOf($))
  expect(grouped.ok).toBe(true)
  expect(grouped.checksum).not.toBe(UNGROUPED_CHECKSUM)
})

// The pane. Keys: the header row is row-t-<group>, its toggle task-toggle-<group>; step rows keep row-s-<id>.
type El = { key?: string; text?: string; props: Record<string, unknown>; children?: Array<{ props?: { key?: string } }> }
type Mounted = { find: (q: { key: string }) => Promise<El | undefined>; press: (q: { key: string }) => Promise<void> }
const draw = async ($: Engine, on: On, steps: Step[], rows = 40): Promise<Mounted> => {
  mock.clock(on)
  atomStore(on, 'ledger', { ...EMPTY, steps })
  atomStore(on, 'activity', IDLE)
  return await $.ui.mount(pane('dock', 80, rows)) as unknown as Mounted
}
const shownKeys = async (ui: Mounted): Promise<string[]> => ((await ui.find({ key: 'steps' }))?.children ?? []).map(child => String(child.props?.key))

test('a task draws a header before its first step, and its steps are indented two columns more', async ($, on) => {
  const ui = await draw($, on, [plan(1, 'completed'), inTask(2, 'g1', 'Build the converter', 'in_progress'), inTask(3, 'g1', 'Build the converter', 'completed'), plan(4)])
  expect(await shownKeys(ui)).toEqual(['row-s-plan:1', 'row-t-g1', 'row-s-plan:2', 'row-s-plan:3', 'row-s-plan:4'])
  const header = await ui.find({ key: 'row-t-g1' })
  expect(header?.text).toContain('Build the converter')
  expect(header?.text).toContain('1/2')
  const plain = Number((await ui.find({ key: 'row-s-plan:4' }))?.props.marginLeft)
  expect(Number((await ui.find({ key: 'row-s-plan:2' }))?.props.marginLeft)).toBe(plain + 2)
  expect(Number((await ui.find({ key: 'row-s-plan:3' }))?.props.marginLeft)).toBe(plain + 2)
  expect(Number(header?.props.marginLeft)).toBe(plain)
})

test('the header glyph follows the derived status of its steps', async ($, on) => {
  const ui = await draw($, on, [inTask(1, 'g1', 'Waiting task', 'completed'), inTask(2, 'g1', 'Waiting task', 'waiting'), inTask(3, 'g2', 'Parked task', 'paused')])
  expect((await ui.find({ key: 'row-t-g1' }))?.text).toContain('◆')
  expect((await ui.find({ key: 'row-t-g2' }))?.text).toContain('⏸')
})

// Invariant: labels number the visible steps in ledger order whatever the folds around them; a header takes the task's S<n>.
test('a header takes the task\'s S number, and a folded task keeps its numbers', async ($, on) => {
  const ui = await draw($, on, [plan(1, 'completed'), inTask(2, 'g1', 'Done task', 'completed'), inTask(3, 'g1', 'Done task', 'completed'), plan(4), inTask(5, 'g2', 'Open task', 'in_progress')])
  expect(await shownKeys(ui)).toEqual(['row-s-plan:1', 'row-t-g1', 'row-s-plan:4', 'row-t-g2', 'row-s-plan:5'])
  expect((await ui.find({ key: 'row-s-plan:1' }))?.text).toMatch(/S1 +│/)
  expect((await ui.find({ key: 'row-t-g1' }))?.text).toMatch(/S2 +│/)
  expect((await ui.find({ key: 'row-s-plan:4' }))?.text).toMatch(/S3 +│/)
  expect((await ui.find({ key: 'row-t-g2' }))?.text).toMatch(/S4 +│/)
  expect((await ui.find({ key: 'row-s-plan:5' }))?.text).toMatch(/S4\.1 +│/)
})

// D7: a finished task is one row until the person opens it.
test('an all-completed task is folded to its header, shows done/total, and the toggle opens and folds it', async ($, on) => {
  const ui = await draw($, on, [inTask(1, 'g1', 'Done task', 'completed', { startedAt: 60_000, endedAt: 360_000 }), inTask(2, 'g1', 'Done task', 'completed', { startedAt: 120_000, endedAt: 600_000 }), plan(3)])
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:3'])
  const header = await ui.find({ key: 'row-t-g1' })
  expect(header?.text).toContain('2/2')
  // The span from the earliest start to the latest end: 540 seconds.
  expect(header?.text).toContain('9m')
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:1', 'row-s-plan:2', 'row-s-plan:3'])
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:3'])
})

test('a task with an unfinished step is open, and the person can fold it', async ($, on) => {
  const ui = await draw($, on, [inTask(1, 'g1', 'Open task', 'completed'), inTask(2, 'g1', 'Open task', 'in_progress')])
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:1', 'row-s-plan:2'])
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-t-g1'])
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:1', 'row-s-plan:2'])
})

// D8: clear completed hides the steps as it always did; a task with none left draws no header.
test('clear completed leaves no header for a task with no visible step', async ($, on) => {
  mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, steps: [inTask(1, 'g1', 'Done task', 'completed'), inTask(2, 'g1', 'Done task', 'completed'), plan(3), inTask(4, 'g2', 'Half task', 'completed'), inTask(5, 'g2', 'Half task', 'pending')] })
  atomStore(on, 'activity', IDLE)
  atomStore(on, 'turn', { currentId: null, gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/config' })
  pluginStore(on)
  blobPool(on)
  on('session.id', () => ({ value: SESSION }))
  const ui = await $.ui.mount(pane('dock', 80, 40)) as unknown as Mounted
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:3', 'row-t-g2', 'row-s-plan:4', 'row-s-plan:5'])
  await ui.press({ key: 'clear-completed' })
  expect(ledger.value.steps.filter(s => s.cleared === true).map(s => s.id)).toEqual(['plan:1', 'plan:2', 'plan:4'])
  expect(await shownKeys(ui)).toEqual(['row-s-plan:3', 'row-t-g2', 'row-s-plan:5'])
  expect((await ui.find({ key: 'row-t-g2' }))?.text).toContain('0/1')
})

// A narrow pane puts the toggle and count on a second line, as it does a step's number; the toggle still works.
test('a narrow pane still draws the header with its toggle and count, and the toggle works', async ($, on) => {
  mock.clock(on)
  atomStore(on, 'ledger', { ...EMPTY, steps: [inTask(1, 'g1', 'Done task', 'completed'), inTask(2, 'g1', 'Done task', 'completed'), plan(3)] })
  atomStore(on, 'activity', IDLE)
  const ui = await $.ui.mount(pane('dock', 30, 40)) as unknown as Mounted
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:3'])
  expect((await ui.find({ key: 'row-t-g1' }))?.text).toContain('2/2')
  await ui.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(ui)).toEqual(['row-t-g1', 'row-s-plan:1', 'row-s-plan:2', 'row-s-plan:3'])
  expect(Number((await ui.find({ key: 'row-s-plan:1' }))?.props.marginLeft)).toBe(2)
})

// Invariant: steps without a task draw as before.
test('steps without a task draw no header and keep their own indent', async ($, on) => {
  const ui = await draw($, on, [plan(1, 'completed'), plan(2, 'in_progress'), plan(3)])
  expect(await shownKeys(ui)).toEqual(['row-s-plan:1', 'row-s-plan:2', 'row-s-plan:3'])
  expect(Number((await ui.find({ key: 'row-s-plan:2' }))?.props.marginLeft)).toBe(2)
})

// Invariant: the window still follows the first unfinished step with headers in the list.
test('a short pane keeps the first unfinished step in view with a folded task above it', async ($, on) => {
  const done = Array.from({ length: 6 }, (_, i) => inTask(i + 1, 'g1', 'Finished task', 'completed'))
  const open = Array.from({ length: 8 }, (_, i) => inTask(i + 7, 'g2', 'Running task', i < 5 ? 'completed' : 'pending'))
  const ui = await draw($, on, [...done, ...open], 12)
  const keys = await shownKeys(ui)
  // The first unfinished step is plan:12. The folded task at the top of the list is scrolled out of view.
  expect(keys).toContain('row-s-plan:12')
  expect(keys).not.toContain('row-t-g1')
})

// Invariant: a scroll-to-row write lands on the same step once headers are in the list.
const RESULT = 'Verified and saved.'
test('R on a task step scrolls the list to that step, whatever header rows sit above it', async ($, on) => {
  mock.clock(on)
  const steps = Array.from({ length: 12 }, (_, i) => inTask(i + 1, 'g1', 'Long task', i < 11 ? 'completed' : 'in_progress', i < 11 ? { startedAt: 1000, endedAt: 2000, resultText: RESULT } : {}))
  const ledger = { ...EMPTY, session_id: SESSION, steps }
  atomStore(on, 'ledger', ledger)
  atomStore(on, 'activity', IDLE)
  atomStore(on, 'durability', { isUnsaved: false, reason: '', baseline: { session_id: SESSION, ledger }, memorySession: SESSION })
  // The window starts at the fourth row of the list: the header, plan:1, plan:2, then plan:3.
  atomStore(on, 'scroll', { questions: null, steps: 3 })
  const ui = await $.ui.mount(pane('dock', 80, 12)) as unknown as Mounted
  expect((await shownKeys(ui))[0]).toBe('row-s-plan:3')
  await ui.press({ key: 'r-plan:5' })
  expect((await shownKeys(ui))[0]).toBe('row-s-plan:5')
})

// D10: the contract names task and group, and the one sentence that tells the model how to use them.
test('track_steps declares task and group and says to call it once per task', async ($, on) => {
  mock.clock(on)
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/config', TRACK_HISTORY_V3: '0' })
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: null, gatedTurnId: null })
  pluginStore(on)
  on('ui.log', () => ({ value: undefined }))
  const payloads: Array<{ name: string; description: string; inputSchema?: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } }> = []
  on('tool.register', (_, e) => { payloads.push({ name: e.name, description: e.description, inputSchema: e.inputSchema as never }); return { value: { tool: `mcp__track__${e.name}` } } })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.id', () => ({ value: SESSION }))
  on('ui.panes', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const steps = payloads.find(payload => payload.name === 'track_steps')!
  expect(steps.description).toContain('For several tasks, call it once per task with task set; add later steps to a task with group.')
  const properties = steps.inputSchema!.properties!
  for (const name of ['task', 'group']) {
    expect(properties[name]!.type).toBe('string')
    expect(properties[name]!.description!.split(/\s+/).length).toBeLessThanOrEqual(30)
  }
  expect(steps.inputSchema!.required).toEqual(['steps'])
})
