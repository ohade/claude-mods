// FIXTURE: review fixes for the task tree (2026-12-02, Ohad: task tree and S<n>.<k> numbering, /sidekick).
// Every place that names a step number agrees with the pane (the banner, the restore result), a task
// title is stored the way a saved one is loaded, a fold choice never leaks to a new task that reuses a
// group id, and the group id and its membership are decided inside the atomic ledger write.
import { expect, mock, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, pane, pluginStore } from './kit'
import type { Engine, On } from './kit'
import type { Ledger, Pending, Step } from '../types'
import { paneBanner } from '../hooks/pane-banner-model'

const OLD = '11111111-2222-4333-8444-555555555555'
const TRACK_STEPS = 'mcp__track__track_steps'
const IDLE = { isWorking: false, agentCalls: [], askCalls: [], background: [], tasks: [] }
const call = ($: Engine, input: Record<string, unknown>) => $.tool.call({ tool: TRACK_STEPS, tool_use_id: `call-${Math.random()}`, ...input } as never)

const plan = (n: number, status: Step['status'] = 'pending', extra: Partial<Step> = {}): Step => ({ id: `plan:${n}`, source: 'plan', subject: `step ${n}`, status, ...extra })
const inTask = (n: number, group: string, title: string, status: Step['status'] = 'pending', extra: Partial<Step> = {}): Step => plan(n, status, { group, groupTitle: title, ...extra })

// R1: the banner names a step the way the pane does.
const bannerSteps = (steps: Step[], working: boolean) => {
  const { openRows } = paneBanner({
    l: { ...EMPTY, steps }, now: { isWorking: working, agentCalls: [], askCalls: [], background: [] }, questions: [], steps,
    phase: 0, isUnsaved: false, unsavedReason: '', pendingCause: undefined, width: 80, questionLabel: id => `Q${id}`,
  })
  return Object.fromEntries(openRows.map(row => [row.key, row.parts.steps]))
}
test('the banner names a waiting step of a task S<n>.<k>, as the pane does', () => {
  const steps = [plan(1, 'completed'), inTask(2, 'g1', 'Task', 'completed'), inTask(3, 'g1', 'Task', 'waiting'), plan(4, 'waiting')]
  expect(bannerSteps(steps, false)['banner-you']).toEqual(['S2.2', 'S3'])
})
test('the banner names a step the main turn works on S<n>.<k>', () => {
  const steps = [plan(1, 'completed'), inTask(2, 'g1', 'Task', 'completed'), inTask(3, 'g1', 'Task', 'in_progress')]
  expect(bannerSteps(steps, true)['banner-working']).toEqual(['S2.2'])
})
test('the banner names a delegated step of a task S<n>.<k>', () => {
  const steps = [plan(1), inTask(2, 'g1', 'Task', 'in_progress', { delegated: true }), inTask(3, 'g1', 'Task', 'in_progress', { delegated: true })]
  expect(bannerSteps(steps, false)['banner-agents']).toEqual(['S2.1', 'S2.2'])
})
test('the banner of a ledger without tasks keeps its flat labels', () => {
  const steps = [plan(1, 'completed'), plan(2, 'waiting'), plan(3, 'waiting')]
  expect(bannerSteps(steps, false)['banner-you']).toEqual(['S2', 'S3'])
})

// R2, R3 setup: a ledger saved by one session and restored into another.
const receipt = (r: { result?: unknown }) => JSON.parse(typeof r.result === 'string' ? r.result : '{}')
const restorable = (on: On, steps: Step[]) => {
  mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, nextQuestionId: 2, session_id: OLD, steps })
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'activity', IDLE)
  atomStore(on, 'scroll', { questions: null, steps: null })
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/config' })
  const store = pluginStore(on)
  let session = OLD
  on('session.id', () => ({ value: session }))
  on('ui.log', () => ({ value: undefined }))
  blobPool(on)
  return { ledger, store, setSession: (id: string) => { session = id } }
}
const checkpointOf = ($: Engine) => $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: OLD } as never)

// R2: a task title is stored as it is loaded (first line, trimmed), so checkpoint and restore agree.
test('a task title is stored normalised, and its checkpoint restores into a second session with a matching checksum', async ($, on) => {
  const { ledger, setSession } = restorable(on, [])
  const result = await call($, { steps: ['Parse input'], task: 'Build it \nmore detail' })
  expect(result.deny).toBeUndefined()
  expect(ledger.value.steps.map(s => s.groupTitle)).toEqual(['Build it'])
  expect(String(result.result)).toContain('Task g1 "Build it":')
  const expected = receipt(await checkpointOf($))
  expect(expected.ok).toBe(true)
  setSession(SESSION)
  ledger.value = { ...EMPTY } as Ledger
  const restored = receipt(await $.tool.call({ tool: 'mcp__track__restore_tracker', from_session: OLD, expected_checkpoint: expected, tool_use_id: 'restore-title' } as never))
  expect(restored).toMatchObject({ ok: true, checksum: expected.checksum })
  expect(restored.applied_checksum).toBe(expected.checksum)
})
test('a task title over 90 characters is still refused on the title as given', async ($, on) => {
  const { ledger } = restorable(on, [])
  const result = await call($, { steps: ['One'], task: `${'t'.repeat(91)}\nmore` })
  expect(String(result.deny)).toContain('task is 91 characters')
  expect(ledger.writes).toEqual([])
})

// R3: the restore result names the in-progress step the way the pane does.
const savedBucket = (steps: Step[]) => ({ v: 1, savedAt: 1, ledger: { ...EMPTY, session_id: OLD, steps } })
const restoreResult = async ($: Engine, on: On, steps: Step[]) => {
  mock.clock(on)
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION })
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  pluginStore(on, { [`s:${OLD}`]: savedBucket(steps) })
  blobPool(on)
  on('session.id', () => ({ value: SESSION }))
  on('ui.log', () => ({ value: undefined }))
  return String((await $.tool.call({ tool: 'mcp__track__restore_tracker', from_session: OLD, tool_use_id: 'restore-where' } as never)).result)
}
test('restore_tracker names an in-progress step of a task S<n>.<k>', async ($, on) => {
  const text = await restoreResult($, on, [plan(1, 'completed'), inTask(2, 'g1', 'Task', 'completed'), inTask(3, 'g1', 'Task', 'in_progress')])
  expect(text).toContain('In progress: S2.2 step 3.')
})
test('restore_tracker without tasks names the step S<n> as before', async ($, on) => {
  const text = await restoreResult($, on, [plan(1, 'completed'), plan(2, 'in_progress')])
  expect(text).toContain('In progress: S2 step 2.')
})

// R4: the person's fold choice belongs to a task, not to a group id a later task may reuse.
type El = { children?: Array<{ props?: { key?: string } }> }
type Mounted = { find: (q: { key: string }) => Promise<El | undefined>; press: (q: { key: string }) => Promise<void>; unmount: () => Promise<void> }
const mount = async ($: Engine): Promise<Mounted> => await $.ui.mount(pane('dock', 80, 40)) as unknown as Mounted
const shownKeys = async (ui: Mounted): Promise<string[]> => ((await ui.find({ key: 'steps' }))?.children ?? []).map(child => String(child.props?.key))
test('a new task that reuses a group id after the old one was cleared starts with the default fold', async ($, on) => {
  mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, steps: [inTask(1, 'g1', 'A', 'in_progress'), inTask(2, 'g1', 'A')] })
  atomStore(on, 'activity', IDLE)
  const first = await mount($)
  expect(await shownKeys(first)).toEqual(['row-t-g1', 'row-s-plan:1', 'row-s-plan:2'])
  await first.press({ key: 'task-toggle-g1' })
  expect(await shownKeys(first)).toEqual(['row-t-g1'])
  // Clear all, then a new task takes g1 again: it is unfinished, so it is open.
  await first.unmount()
  ledger.value = { ...EMPTY, steps: [inTask(1, 'g1', 'A', 'in_progress', { cleared: true }), inTask(2, 'g1', 'A', 'pending', { cleared: true }), inTask(3, 'g1', 'B', 'pending')] }
  expect(await shownKeys(await mount($))).toEqual(['row-t-g1', 'row-s-plan:3'])
})
test('the same task keeps its fold choice', async ($, on) => {
  mock.clock(on)
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, steps: [inTask(1, 'g1', 'A', 'in_progress'), inTask(2, 'g1', 'A')] })
  atomStore(on, 'activity', IDLE)
  const ui = await mount($)
  await ui.press({ key: 'task-toggle-g1' })
  await ui.unmount()
  expect(await shownKeys(await mount($))).toEqual(['row-t-g1'])
})

// R5, R6: another writer lands between this call's reads and its compare-and-set write.
// The ledger below lets one writer in just before the first write, so that write misses and
// the call recomputes against the fresh ledger.
const racyLedger = (on: On, initial: Ledger, otherWriter: (current: Ledger) => Ledger) => {
  const held = { value: initial, version: 1 }
  let landed = false
  on('state.get', { plugin: 'track', key: ['ledger'] }, () => ({ value: { value: held.value, version: held.version } }))
  on('state.set', { plugin: 'track', key: ['ledger'] }, (_, e) => {
    if (!landed) {
      landed = true
      held.value = otherWriter(held.value)
      held.version += 1
    }
    if (e.ifVersion !== undefined && e.ifVersion !== held.version) return { value: { isSet: false as const, version: held.version } }
    held.value = e.value as Ledger
    held.version += 1
    return { value: { isSet: true as const, version: held.version } }
  })
  return held
}
const prepareRace = (on: On, initial: Ledger, otherWriter: (current: Ledger) => Ledger) => {
  mock.clock(on)
  const held = racyLedger(on, initial, otherWriter)
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null, eventOrder: 1 })
  atomStore(on, 'activity', IDLE)
  atomStore(on, 'scroll', { questions: null, steps: null })
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/config' })
  pluginStore(on)
  blobPool(on)
  on('session.id', () => ({ value: SESSION }))
  on('ui.log', () => ({ value: undefined }))
  return held
}

test('a task takes its group id from the ledger at the write, not from the read before it', async ($, on) => {
  const held = prepareRace(on, { ...EMPTY, session_id: SESSION, steps: [plan(1, 'in_progress')] },
    current => ({ ...current, steps: [...current.steps, inTask(2, 'g1', 'Other writer')] }))
  const result = await call($, { steps: ['Mine'], task: 'My task' })
  expect(String(result.result)).toContain('Task g2 "My task":')
  expect(held.value.steps.map(s => [s.id, s.group])).toEqual([['plan:1', undefined], ['plan:2', 'g1'], ['plan:3', 'g2']])
})

test('a group that left the ledger before the write is refused and nothing is written for it', async ($, on) => {
  const held = prepareRace(on, { ...EMPTY, session_id: SESSION, steps: [inTask(1, 'g1', 'Task', 'in_progress')] },
    current => ({ ...current, steps: [] }))
  const result = await call($, { steps: ['Late'], group: 'g1' })
  expect(String(result.result)).toContain('track_steps: no group g1')
  expect(held.value.steps).toEqual([])
})
