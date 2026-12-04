// TRACK-46: a Stop snapshot is built from the ledger, the turn, the activity and the pending inputs. A session
// switch clears the last three before it writes the new owner, so a publish that read the turn before the
// ownership reads could carry A's turn evidence under B's session id. Both cases trigger a tokenless publish
// through classic.Stop, whose first durability read is the publish's own (stopEvent reads only turn and pending).
// A save under a new session hands the rows over without a switch (the checkpoint tool, session.end): it clears
// the previous owner's turn too. A publish the fence skips queues one replacement, so a failed switch leaves no stale snapshot.
import { expect, test } from 'claude-code/testing'
import type { Activity, Ledger, Pending, Turn } from '../types'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore } from './kit'
import type { On, StateKey } from './kit'

const OTHER = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
type Snapshot = { session_id: string; turn_id: string | null; open: Array<{ id: number; head: string }>; response?: { turn_id: string; request_id: string } }
const RESPONSE = { turn_id: 'turn-a', request_id: 'response-a', arrow_ids: [] as string[] }
const idle = (): Activity => ({ isWorking: false, agentCalls: [], askCalls: [], background: [], tasks: [] })
const turnOfA = (): Turn => ({ currentId: 'turn-a', gatedTurnId: null, eventOrder: 0,
  freshness: { turnId: 'turn-a', edits: [], bash: [], steps: [], completed: [], waiting: [], response: RESPONSE, held: [], nudged: [] } })
const turnOf = (id: string): Turn => ({ currentId: id, gatedTurnId: null, eventOrder: 0,
  freshness: { turnId: id, edits: [], bash: [], steps: [], completed: [], waiting: [], response: { turn_id: id, request_id: `response-${id}`, arrow_ids: [] }, held: [], nudged: [] } })
const stopPayload = (session: string) => ({ stop_hook_active: false, session_id: session }) as never
const timers = globalThis as unknown as { setTimeout: (run: () => void, ms: number) => unknown }
const STOP_SNAPSHOT_SKIP = 'track: Stop snapshot not published: session owner changed'

// Holds the first read of `key` after arm(). By default the read takes its answer first, so the run keeps the value
// from before whatever the test does during the hold. With `beforeServing` the answer is taken after the release,
// so the read sees what the test wrote during the hold; `hold.served` keeps that answer. arm() settles once the
// read is held; release() lets it return.
const holdRead = (on: On, key: StateKey, options: { beforeServing?: true } = {}) => {
  const hold = { fired: 0, served: undefined as unknown, onHeld: undefined as (() => void) | undefined, release: () => {} }
  on('state.get', { plugin: 'track', key: [key] }, async (_, e, next) => {
    const early = options.beforeServing === undefined ? await next(e) : undefined
    const heldRead = hold.onHeld
    if (heldRead === undefined) return early ?? next(e)
    hold.onHeld = undefined
    hold.fired++
    await new Promise<void>(resolve => { hold.release = resolve; heldRead() })
    const answer = early ?? await next(e)
    hold.served = answer
    return answer
  })
  return { hold, arm: () => new Promise<void>(resolve => { hold.onHeld = resolve }) }
}

// The ledger that a held `ledger` read returned, as the atom store answers it.
const servedLedger = (hold: { served: unknown }) => (hold.served as { value: { value: Ledger } }).value.value

// A snapshot list of every TRACK_GATE_SNAPSHOT value set, in order.
const recordSnapshots = (on: On) => {
  const snapshots: Snapshot[] = []
  on('env.set', { name: /^TRACK_GATE_SNAPSHOT$/ }, (_, e) => { snapshots.push(JSON.parse(String(e.value)) as Snapshot); return { value: {} } })
  return snapshots
}

const expectNoTurnOfAUnderOther = (snapshots: Snapshot[]) => {
  expect(snapshots.filter(s => s.session_id === OTHER && s.turn_id === 'turn-a'), 'A\'s turn published under B').toEqual([])
}

test('a switch between the publish\'s turn and ledger reads publishes no other owner\'s turn', async ($, on) => {
  let current = SESSION
  const gate = holdRead(on, 'durability')
  const durability = atomStore<{ isUnsaved: boolean; reason: string; memorySession?: string }>(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION })
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1 })
  const turn = atomStore<Turn>(on, 'turn', turnOfA())
  const activity = atomStore<Activity>(on, 'activity', idle())
  const pending = atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  pluginStore(on)
  logs(on)
  on('session.id', () => ({ value: current }))
  on('classic.Stop', () => ({}))
  const snapshots = recordSnapshots(on)
  const held = gate.arm()
  const stop = $.classic.Stop(stopPayload(SESSION))
  await held
  // The switch's writes, in switchOwner and applyRestored order, while the publish waits on its durability read.
  turn.value = { currentId: null, gatedTurnId: null }
  activity.value = idle()
  pending.value = { ...pending.value, inputs: [] }
  ledger.value = { ...EMPTY, session_id: OTHER, v: 1 }
  durability.value = { ...durability.value, memorySession: OTHER }
  current = OTHER
  gate.hold.release()
  await stop
  expect(gate.hold.fired, 'control: the publish\'s durability read was held once').toBe(1)
  expectNoTurnOfAUnderOther(snapshots)
  expect(snapshots.filter(s => s.session_id === OTHER && s.response?.request_id === RESPONSE.request_id), 'A\'s response receipt published under B').toEqual([])
})

test('a switch that starts during the publish publishes no other session\'s turn', async ($, on) => {
  let current = SESSION
  const gate = holdRead(on, 'activity')
  const turn = atomStore<Turn>(on, 'turn', turnOfA())
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, v: 1 })
  atomStore<Activity>(on, 'activity', idle())
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'durability', { isUnsaved: false, reason: '' })
  atomStore(on, 'scroll', { questions: null, steps: null })
  blobPool(on)
  pluginStore(on)
  const lines = logs(on)
  on('session.id', () => ({ value: current }))
  on('session.messages', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  on('classic.SessionStart', () => ({}))
  const snapshots = recordSnapshots(on)
  const held = gate.arm()
  const stop = $.classic.Stop(stopPayload(SESSION))
  await held
  current = OTHER
  // The switch's own publish queues behind the held run, so it cannot be awaited before the release.
  const resume = $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  let cleared = false
  for (let tries = 0; tries < 500 && !cleared; tries++) {
    cleared = turn.value.currentId === null
    if (!cleared) await new Promise<void>(resolve => timers.setTimeout(resolve, 1))
  }
  gate.hold.release()
  await stop
  await resume
  expect(gate.hold.fired, 'control: the publish\'s activity read was held once').toBe(1)
  expect(cleared, 'control: the switch cleared the turn during the hold').toBe(true)
  expectNoTurnOfAUnderOther(snapshots)
  expect(lines).toContain(STOP_SNAPSHOT_SKIP)
  expect(snapshots.at(-1), 'the switch\'s own publish followed').toMatchObject({ session_id: OTHER, turn_id: null })
})

const waitFor = async (isDone: () => boolean) => {
  for (let tries = 0; tries < 500 && !isDone(); tries++) await new Promise<void>(resolve => timers.setTimeout(resolve, 1))
  return isDone()
}

for (const entry of ['checkpoint', 'session.end'] as const) {
  test(entry === 'checkpoint' ? 'a checkpoint under a new session publishes no previous owner\'s turn' : 'a session end under a new session publishes no previous owner\'s turn', async ($, on) => {
    atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1, nextQuestionId: 2,
      questions: [{ id: 1, head: 'row of A', at: 1, turnId: 'turn-a', status: 'open' as const }] } as Ledger)
    atomStore(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION })
    atomStore<Turn>(on, 'turn', turnOfA())
    atomStore<Activity>(on, 'activity', idle())
    atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
    atomStore(on, 'scroll', { questions: null, steps: null })
    blobPool(on)
    pluginStore(on)
    logs(on)
    on('session.id', () => ({ value: OTHER }))
    on('session.end', () => ({ sessionId: OTHER }))
    on('session.messages', () => ({ value: [] }))
    const snapshots = recordSnapshots(on)
    if (entry === 'checkpoint') await $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: OTHER } as never)
    else await $.session.end({ reason: 'resume' } as never)
    const underOther = snapshots.filter(s => s.session_id === OTHER)
    expect(underOther.length, 'control: the save published under the new session').toBeGreaterThan(0)
    expectNoTurnOfAUnderOther(snapshots)
    expect(underOther.filter(s => s.response?.request_id === RESPONSE.request_id), 'A\'s response receipt published under B').toEqual([])
    expect(underOther.filter(s => s.open.some(q => q.head === 'row of A')), 'A\'s open question published under B').toEqual([])
  })
}

test('a publish that starts before a switch clears the turn publishes no previous turn', async ($, on) => {
  let current = SESSION
  const switchRead = holdRead(on, 'ledger')
  const publishRead = holdRead(on, 'activity')
  // The switch's first durability read after the clear is its resume's: the clear's epoch move has run by then.
  const afterClear = { reads: 0 }
  on('state.get', { plugin: 'track', key: ['durability'] }, (_, e, next) => {
    if (turn.value.currentId === null) afterClear.reads++
    return next(e)
  })
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, v: 1 })
  atomStore(on, 'durability', { isUnsaved: false, reason: '' })
  const turn = atomStore<Turn>(on, 'turn', turnOfA())
  atomStore<Activity>(on, 'activity', idle())
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  blobPool(on)
  pluginStore(on)
  logs(on)
  on('session.id', () => ({ value: current }))
  on('session.messages', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  on('classic.SessionStart', () => ({}))
  const snapshots = recordSnapshots(on)
  current = OTHER
  // The switch moves the epoch, then stops on its own owner read, before it clears anything.
  const switchHeld = switchRead.arm()
  const resume = $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  await switchHeld
  // A publish that starts now captures the moved epoch and reads A's turn, then waits on its activity read.
  const publishHeld = publishRead.arm()
  const stop = $.classic.Stop(stopPayload(OTHER))
  await publishHeld
  switchRead.hold.release()
  const cleared = await waitFor(() => turn.value.currentId === null)
  // The clear's remaining updates and its epoch move follow the turn write; the switch's next read comes after them.
  const reachedNext = await waitFor(() => afterClear.reads > 0)
  publishRead.hold.release()
  await stop
  await resume
  expect(switchRead.hold.fired, 'control: the switch\'s owner read was held once').toBe(1)
  expect(publishRead.hold.fired, 'control: the publish\'s activity read was held once').toBe(1)
  expect(cleared, 'control: the switch cleared the turn during the publish').toBe(true)
  expect(reachedNext, 'control: the switch reached its next read before the publish was released').toBe(true)
  expectNoTurnOfAUnderOther(snapshots)
  expect(snapshots.at(-1), 'the last snapshot is the new session\'s').toMatchObject({ session_id: OTHER, turn_id: null })
})

test('a publish skipped by a failed same-session resume is replaced', async ($, on) => {
  const gate = holdRead(on, 'activity')
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1 })
  const durability = atomStore<{ isUnsaved: boolean; reason: string; memorySession?: string }>(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION })
  atomStore<Turn>(on, 'turn', turnOfA())
  atomStore<Activity>(on, 'activity', idle())
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  blobPool(on)
  // The fault: the resume's writer lease is refused, so the resume fails before applyRestored publishes.
  pluginStore(on, {}, 4 * 1024 * 1024, { leaseFailure: 'lease helper unavailable' })
  const lines = logs(on)
  on('session.id', () => ({ value: SESSION }))
  on('session.messages', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  on('classic.SessionStart', () => ({}))
  const snapshots = recordSnapshots(on)
  const held = gate.arm()
  const stop = $.classic.Stop(stopPayload(SESSION))
  await held
  // The engine fails the hook closed, so the call itself resolves; the failed resume marks the durability atom.
  const resume = $.classic.SessionStart({ source: 'resume', session_id: SESSION } as never)
  const failed = await waitFor(() => durability.value.reason.includes('lease helper unavailable'))
  const before = snapshots.length
  gate.hold.release()
  await stop
  await resume
  const replaced = await waitFor(() => snapshots.length > before)
  expect(gate.hold.fired, 'control: the publish\'s activity read was held once').toBe(1)
  expect(failed, 'control: the resume ended during the hold').toBe(true)
  expect(durability.value.isUnsaved, 'the failed resume left the session unsaved').toBe(true)
  expect(before, 'control: nothing was published before the release').toBe(0)
  expect(lines).toContain(STOP_SNAPSHOT_SKIP)
  expect(replaced, 'a publish followed the skipped one').toBe(true)
  expect(snapshots.slice(before).filter(s => s.session_id === SESSION && s.turn_id === 'turn-a'), 'the replacement publish').not.toEqual([])
})

// A save that runs while a switch to its session is registered but has not cleared yet: the switch moved the epoch
// and waits on its owner read, so the save's handoff must clear for itself or it publishes A's turn under B.
for (const entry of ['checkpoint', 'session.end'] as const) {
  test(entry === 'checkpoint' ? 'a checkpoint during a switch that has not cleared publishes no previous owner\'s turn' : 'a session end during a switch that has not cleared publishes no previous owner\'s turn', async ($, on) => {
    const switchRead = holdRead(on, 'ledger', { beforeServing: true })
    atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1, nextQuestionId: 2,
      questions: [{ id: 1, head: 'row of A', at: 1, turnId: 'turn-a', status: 'open' as const }] } as Ledger)
    atomStore(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION })
    const turn = atomStore<Turn>(on, 'turn', turnOfA())
    atomStore<Activity>(on, 'activity', idle())
    atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
    atomStore(on, 'scroll', { questions: null, steps: null })
    blobPool(on)
    pluginStore(on)
    logs(on)
    on('session.id', () => ({ value: OTHER }))
    on('session.end', () => ({ sessionId: OTHER }))
    on('session.messages', () => ({ value: [] }))
    on('classic.SessionStart', () => ({}))
    const snapshots = recordSnapshots(on)
    // The switch moves the epoch, then stops before its owner read is served, so it reads the ledger as the save leaves it.
    const switchHeld = switchRead.arm()
    const resume = $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
    await switchHeld
    if (entry === 'checkpoint') await $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: OTHER } as never)
    else await $.session.end({ reason: 'resume' } as never)
    switchRead.hold.release()
    await resume
    expect(switchRead.hold.fired, 'control: the switch\'s owner read was held once').toBe(1)
    expect(servedLedger(switchRead.hold).session_id, 'control: the held owner read returned the ledger the save stamped').toBe(OTHER)
    expectNoTurnOfAUnderOther(snapshots)
    expect(snapshots.filter(s => s.session_id === OTHER && s.response?.request_id === RESPONSE.request_id), 'A\'s response receipt published under B').toEqual([])
    expect(turn.value.currentId, 'the turn atom holds no turn of A').toBeNull()
  })
}

test('a publish that starts during the clear\'s own writes publishes no previous turn', async ($, on) => {
  let current = SESSION
  // The clear's first write is its turn write: hold it before it lands, so the clear is half done.
  const turnWrite = { fired: 0, onHeld: undefined as (() => void) | undefined, release: () => {} }
  on('state.set', { plugin: 'track', key: ['turn'] }, async (_, e, next) => {
    const heldWrite = turnWrite.onHeld
    if (heldWrite !== undefined) {
      turnWrite.onHeld = undefined
      turnWrite.fired++
      await new Promise<void>(resolve => { turnWrite.release = resolve; heldWrite() })
    }
    return next(e)
  })
  const publishRead = holdRead(on, 'activity')
  const afterClear = { reads: 0 }
  on('state.get', { plugin: 'track', key: ['durability'] }, (_, e, next) => {
    if (turn.value.currentId === null) afterClear.reads++
    return next(e)
  })
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, v: 1 })
  atomStore(on, 'durability', { isUnsaved: false, reason: '' })
  const turn = atomStore<Turn>(on, 'turn', turnOfA())
  atomStore<Activity>(on, 'activity', idle())
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  blobPool(on)
  pluginStore(on)
  logs(on)
  on('session.id', () => ({ value: current }))
  on('session.messages', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  on('classic.SessionStart', () => ({}))
  const snapshots = recordSnapshots(on)
  current = OTHER
  const writeHeld = new Promise<void>(resolve => { turnWrite.onHeld = resolve })
  const resume = $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  await writeHeld
  // A publish that starts now reads A's turn, then waits on its activity read; the clear has not written yet.
  const publishHeld = publishRead.arm()
  const stop = $.classic.Stop(stopPayload(OTHER))
  await publishHeld
  turnWrite.release()
  const cleared = await waitFor(() => turn.value.currentId === null)
  const reachedNext = await waitFor(() => afterClear.reads > 0)
  publishRead.hold.release()
  await stop
  await resume
  expect(turnWrite.fired, 'control: the clear\'s turn write was held once').toBe(1)
  expect(publishRead.hold.fired, 'control: the publish\'s activity read was held once').toBe(1)
  expect(cleared, 'control: the switch cleared the turn during the publish').toBe(true)
  expect(reachedNext, 'control: the switch reached its next read before the publish was released').toBe(true)
  expectNoTurnOfAUnderOther(snapshots)
  expect(snapshots.at(-1), 'the last snapshot is the new session\'s').toMatchObject({ session_id: OTHER, turn_id: null })
})

test('a second publish skipped by a failed resume is also replaced', async ($, on) => {
  const gate = holdRead(on, 'activity')
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1 })
  const durability = atomStore<{ isUnsaved: boolean; reason: string; memorySession?: string }>(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION })
  atomStore<Turn>(on, 'turn', turnOfA())
  atomStore<Activity>(on, 'activity', idle())
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  blobPool(on)
  pluginStore(on, {}, 4 * 1024 * 1024, { leaseFailure: 'lease helper unavailable' })
  logs(on)
  on('session.id', () => ({ value: SESSION }))
  on('session.messages', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  on('classic.SessionStart', () => ({}))
  const snapshots = recordSnapshots(on)
  const rounds: Array<{ failed: boolean; before: number; replaced: boolean; replacement: Snapshot[] }> = []
  for (let round = 0; round < 2; round++) {
    // The same sequence as the case above, run again after the first replacement ended.
    durability.value = { ...durability.value, isUnsaved: false, reason: '' }
    const held = gate.arm()
    const stop = $.classic.Stop(stopPayload(SESSION))
    await held
    const resume = $.classic.SessionStart({ source: 'resume', session_id: SESSION } as never)
    const failed = await waitFor(() => durability.value.reason.includes('lease helper unavailable'))
    const before = snapshots.length
    gate.hold.release()
    await stop
    await resume
    const replaced = await waitFor(() => snapshots.length > before)
    rounds.push({ failed, before, replaced, replacement: snapshots.slice(before).filter(s => s.session_id === SESSION && s.turn_id === 'turn-a') })
  }
  expect(gate.hold.fired, 'control: each publish\'s activity read was held once').toBe(2)
  expect(rounds.map(r => r.failed), 'control: each resume ended during its hold').toEqual([true, true])
  expect(rounds[1]?.before, 'control: the second round started after the first replacement').toBeGreaterThan(0)
  expect(rounds.map(r => r.replaced), 'a publish followed each skipped one').toEqual([true, true])
  expect(rounds[1]?.replacement, 'the second replacement publish').not.toEqual([])
})

test('a save after a failed switch and a same-session resume still clears', async ($, on) => {
  let current = OTHER
  const switchRead = holdRead(on, 'ledger', { beforeServing: true })
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1, nextQuestionId: 2,
    questions: [{ id: 1, head: 'row of A', at: 1, turnId: 'turn-a', status: 'open' as const }] } as Ledger)
  const durability = atomStore<{ isUnsaved: boolean; reason: string; memorySession?: string }>(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION })
  const turn = atomStore<Turn>(on, 'turn', turnOf('turn-a'))
  atomStore<Activity>(on, 'activity', idle())
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  blobPool(on)
  const lease: { leaseFailure?: string } = { leaseFailure: 'lease helper unavailable' }
  pluginStore(on, {}, 4 * 1024 * 1024, lease)
  logs(on)
  on('session.id', () => ({ value: current }))
  on('session.end', () => ({ sessionId: current }))
  on('session.messages', () => ({ value: [] }))
  on('classic.SessionStart', () => ({}))
  const snapshots = recordSnapshots(on)
  // 1. The switch to B clears, then its writer lease is refused: the clear record names B at the epoch it left.
  await $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  const failedSwitch = durability.value.reason
  const turnAfterFailedSwitch = turn.value.currentId
  // 2. A resumes in the same session: the epoch moves again, with no clear.
  lease.leaseFailure = undefined
  current = SESSION
  await $.classic.SessionStart({ source: 'resume', session_id: SESSION } as never)
  // 3. A loads a new turn, as a turn start and its Stop receipt would.
  turn.value = turnOf('turn-a2')
  // 4. A second switch to B waits before its owner read is served, and a save under B runs in that window.
  current = OTHER
  const switchHeld = switchRead.arm()
  const resume = $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  await switchHeld
  await $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: OTHER } as never)
  switchRead.hold.release()
  await resume
  expect(failedSwitch, 'control: the first switch to B failed').toContain('lease helper unavailable')
  expect(turnAfterFailedSwitch, 'control: the failed switch cleared the turn').toBeNull()
  expect(switchRead.hold.fired, 'control: the second switch\'s owner read was held once').toBe(1)
  expect(servedLedger(switchRead.hold).session_id, 'control: the held owner read returned the ledger the save stamped').toBe(OTHER)
  expect(snapshots.filter(s => s.session_id === OTHER && s.turn_id === 'turn-a2'), 'A\'s new turn published under B').toEqual([])
})
