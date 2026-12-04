// TRACK-46: a Stop snapshot is built from the ledger, the turn, the activity and the pending inputs. A session
// switch clears the last three before it writes the new owner, so a publish that read the turn before the
// ownership reads could carry A's turn evidence under B's session id. Both cases trigger a tokenless publish
// through classic.Stop, whose first durability read is the publish's own (stopEvent reads only turn and pending).
// A save under a new session hands the rows over without a switch (the checkpoint tool, session.end): it clears
// the previous owner's turn too. A publish the fence skips queues one replacement, so a failed switch leaves no stale snapshot.
import { expect, test } from 'claude-code/testing'
import type { Activity, Ledger, Pending, Turn } from '../types'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore } from './kit'
import type { Engine, On, StateKey } from './kit'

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

// A save under a new session clears the previous owner's turn, activity and pending inputs only when the rows handoff
// commits: a refused archive or a refused owner write leaves them as they were, so a later publish under A still carries them.
const INPUT_OF_A = { id: 7, head: 'request of A', excerpt: 'request of A', textHash: 'c'.repeat(64), turnId: 'turn-a' }
const workingActivity = (): Activity => ({ ...idle(), isWorking: true, mainTurnId: 'turn-a' })
const previousOwnerState = (on: On, store: Parameters<typeof pluginStore>[3] = {}) => {
  const state = {
    ledger: atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1, nextQuestionId: 2,
      questions: [{ id: 1, head: 'row of A', at: 1, turnId: 'turn-a', status: 'open' as const }] } as Ledger),
    durability: atomStore<{ isUnsaved: boolean; reason: string; memorySession?: string }>(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION }),
    turn: atomStore<Turn>(on, 'turn', turnOfA()),
    activity: atomStore<Activity>(on, 'activity', workingActivity()),
    pending: atomStore<Pending>(on, 'pending', { inputs: [INPUT_OF_A], nextId: 8 }),
  }
  atomStore(on, 'scroll', { questions: null, steps: null })
  blobPool(on)
  pluginStore(on, {}, 4 * 1024 * 1024, store)
  logs(on)
  on('session.messages', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  return state
}
const checkpointUnder = ($: Engine) => $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: OTHER } as never)
const checkpointResult = (call: { result?: unknown }) => JSON.parse(String(call.result)) as { ok: boolean; reason?: string }

test('a checkpoint whose archive is refused keeps the previous owner\'s turn and inputs', async ($, on) => {
  let current = OTHER
  const refusals = { count: 0 }
  const state = previousOwnerState(on, { refuseSet: key => {
    if (!key.startsWith(`r:${OTHER}:session-switch-`)) return undefined
    refusals.count++
    return 'archive refused'
  } })
  on('session.id', () => ({ value: current }))
  const snapshots = recordSnapshots(on)
  const saved = checkpointResult(await checkpointUnder($))
  expect(refusals.count, 'control: the archive write was refused once').toBe(1)
  expect(saved.ok, 'control: the checkpoint reported failure').toBe(false)
  expect(state.ledger.value.session_id, 'the ledger still names A').toBe(SESSION)
  expect(state.durability.value.memorySession, 'the memory owner is still A').toBe(SESSION)
  expect(state.turn.value.currentId, 'A\'s turn is kept').toBe('turn-a')
  expect(state.activity.value, 'A\'s activity is kept').toEqual(workingActivity())
  expect(state.pending.value.inputs, 'A\'s pending input is kept').toEqual([INPUT_OF_A])
  current = SESSION
  await $.classic.Stop(stopPayload(SESSION))
  expect(snapshots.at(-1), 'a later publish under A carries the turn and the input').toMatchObject({ session_id: SESSION, turn_id: 'turn-a', inputs: [{ id: 7 }] })
})

test('a ledger change during a save\'s clear puts the previous owner\'s state back', async ($, on) => {
  const turnWrite = { fired: 0, onHeld: undefined as (() => void) | undefined, release: () => {} }
  // The clear's first write is its turn write: hold it before it lands.
  on('state.set', { plugin: 'track', key: ['turn'] }, async (_, e, next) => {
    const heldWrite = turnWrite.onHeld
    if (heldWrite !== undefined) {
      turnWrite.onHeld = undefined
      turnWrite.fired++
      await new Promise<void>(resolve => { turnWrite.release = resolve; heldWrite() })
    }
    return next(e)
  })
  const state = previousOwnerState(on)
  let current = OTHER
  on('session.id', () => ({ value: current }))
  const snapshots = recordSnapshots(on)
  const writeHeld = new Promise<void>(resolve => { turnWrite.onHeld = resolve })
  const first = checkpointUnder($)
  await writeHeld
  const turnAtHold = state.turn.value.currentId
  // Another write changes A's ledger while the clear waits, so the owner write's stale check refuses.
  state.ledger.value = { ...state.ledger.value, nextQuestionId: 3, questions: [...state.ledger.value.questions,
    { id: 2, head: 'second row of A', at: 2, turnId: 'turn-a', status: 'open' as const }] }
  state.ledger.version++
  turnWrite.release()
  const failed = checkpointResult(await first)
  expect(turnWrite.fired, 'control: the clear\'s turn write was held once').toBe(1)
  expect(turnAtHold, 'control: the turn was still A\'s while the write was held').toBe('turn-a')
  expect(failed.ok, 'control: the first checkpoint failed').toBe(false)
  expect(failed.reason, 'control: the stale ledger check refused the owner write').toContain('ledger changed during session switch')
  expect(state.ledger.value.session_id, 'the ledger still names A').toBe(SESSION)
  expect(state.durability.value.memorySession, 'the memory owner is still A').toBe(SESSION)
  expect(state.turn.value.currentId, 'A\'s turn is put back').toBe('turn-a')
  expect(state.turn.value, 'A\'s whole turn is put back, response receipt included').toEqual(turnOfA())
  expect(state.activity.value, 'A\'s activity is put back').toEqual(workingActivity())
  expect(state.pending.value.inputs, 'A\'s pending input is put back').toEqual([INPUT_OF_A])
  current = SESSION
  await $.classic.Stop(stopPayload(SESSION))
  expect(snapshots.at(-1), 'a publish under A after the restore carries its response receipt').toMatchObject({ session_id: SESSION, turn_id: 'turn-a', response: { request_id: RESPONSE.request_id } })
  current = OTHER
  // With the ledger unchanged, the second save under B clears again and hands the rows over.
  const second = checkpointResult(await checkpointUnder($))
  expect(second.ok, 'control: the second checkpoint succeeded').toBe(true)
  expect(snapshots.filter(s => s.session_id === OTHER && s.turn_id === 'turn-a'), 'A\'s turn published under B').toEqual([])
  expect(state.turn.value.currentId, 'the second save cleared the turn').toBeNull()
})

// The ledger write committed and only the durability write was refused: the rows already belong to the new session, so the clear stays.
test('a refused owner-state write after the ledger handoff keeps the clear', async ($, on) => {
  const refusals = { count: 0 }
  on('state.set', { plugin: 'track', key: ['durability'] }, (_, e, next) => {
    if ((e.value as { memorySession?: string }).memorySession !== OTHER) return next(e)
    refusals.count++
    return { deny: 'owner state refused' }
  })
  const state = previousOwnerState(on)
  on('session.id', () => ({ value: OTHER }))
  const snapshots = recordSnapshots(on)
  const saved = checkpointResult(await checkpointUnder($))
  expect(refusals.count, 'control: the owner-state write was refused once').toBe(1)
  expect(saved.ok, 'control: the checkpoint reported failure').toBe(false)
  expect(state.ledger.value.session_id, 'the ledger write committed: it names the new session').toBe(OTHER)
  expect(state.turn.value.currentId, 'A\'s turn stays cleared').toBeNull()
  expect(state.pending.value.inputs, 'A\'s pending inputs stay cleared').toEqual([])
  expectNoTurnOfAUnderOther(snapshots)
})

// A save's refused owner write puts the cleared state back only while no other ownership event has happened since the clear,
// and it never hides the owner write's own error. The restore's writes are held or refused through these helpers.
const holdSet = (on: On, key: 'turn' | 'activity', match: (value: unknown) => boolean) => {
  const hold = { fired: 0, armed: undefined as (() => void) | undefined, release: () => {} }
  on('state.set', { plugin: 'track', key: [key] }, async (_, e, next) => {
    const armed = hold.armed
    if (armed !== undefined && match(e.value)) {
      hold.armed = undefined
      hold.fired++
      await new Promise<void>(resolve => { hold.release = resolve; armed() })
    }
    return next(e)
  })
  return { hold, arm: () => new Promise<void>(resolve => { hold.armed = resolve }) }
}
const addRowToLedgerOfA = (state: ReturnType<typeof previousOwnerState>) => {
  state.ledger.value = { ...state.ledger.value, nextQuestionId: 3, questions: [...state.ledger.value.questions,
    { id: 2, head: 'second row of A', at: 2, turnId: 'turn-a', status: 'open' as const }] }
  state.ledger.version++
}
const isClearedTurn = (value: unknown) => (value as Turn).currentId === null
const isTurnOfA = (value: unknown) => (value as Turn).currentId === 'turn-a'

test('a switch during the restore keeps the clear', async ($, on) => {
  const clearTurn = holdSet(on, 'turn', isClearedTurn)
  const restoreTurn = holdSet(on, 'turn', isTurnOfA)
  const switchActivity = holdSet(on, 'activity', value => (value as Activity).isWorking === false)
  const state = previousOwnerState(on)
  on('classic.SessionStart', () => ({}))
  on('session.id', () => ({ value: OTHER }))
  const snapshots = recordSnapshots(on)
  // 1. The save's clear is held on its turn write, and A's ledger changes, so the owner write's stale check will refuse.
  const clearHeld = clearTurn.arm()
  const first = checkpointUnder($)
  await clearHeld
  addRowToLedgerOfA(state)
  // 2. The clear finishes and the owner write fails; the restore's turn write is held.
  const restoreHeld = restoreTurn.arm()
  clearTurn.hold.release()
  await restoreHeld
  const clearsBefore = state.turn.writes.filter(isClearedTurn).length
  // 3. A switch to B starts during that hold and stops on its own activity write, after clearing the turn.
  const switchHeld = switchActivity.arm()
  const resume = $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  await switchHeld
  const clearsAtSwitchHold = state.turn.writes.filter(isClearedTurn).length
  restoreTurn.hold.release()
  const failed = checkpointResult(await first)
  switchActivity.hold.release()
  await resume
  expect(restoreTurn.hold.fired, 'control: the restore\'s turn write was held once').toBe(1)
  expect(failed.ok, 'control: the first checkpoint failed').toBe(false)
  expect(failed.reason, 'control: the stale ledger check refused the owner write').toContain('ledger changed during session switch')
  expect(clearsAtSwitchHold - clearsBefore, 'control: the switch cleared the turn during the restore\'s hold').toBe(1)
  expect(state.ledger.value.session_id, 'control: the switch handed the rows to B').toBe(OTHER)
  expect(snapshots.filter(s => s.session_id === OTHER && s.turn_id === 'turn-a'), 'A\'s turn published under B').toEqual([])
  expect(state.turn.value.currentId, 'the restore did not put A\'s turn back over the switch\'s clear').toBeNull()
})

test('a refused restore write keeps the original error and a later save still clears', async ($, on) => {
  const clearTurn = holdSet(on, 'turn', isClearedTurn)
  const refusals = { count: 0, armed: false }
  on('state.set', { plugin: 'track', key: ['activity'] }, (_, e, next) => {
    if (!refusals.armed || (e.value as Activity).isWorking !== true) return next(e)
    refusals.armed = false
    refusals.count++
    return { deny: 'render in progress' }
  })
  const state = previousOwnerState(on)
  on('session.id', () => ({ value: OTHER }))
  const snapshots = recordSnapshots(on)
  const clearHeld = clearTurn.arm()
  const first = checkpointUnder($)
  await clearHeld
  addRowToLedgerOfA(state)
  // The restore's activity write is refused, after its turn write landed.
  refusals.armed = true
  clearTurn.hold.release()
  const failed = checkpointResult(await first)
  const turnAfterFirst = state.turn.value.currentId
  const second = checkpointResult(await checkpointUnder($))
  expect(refusals.count, 'control: the restore\'s activity write was refused once').toBe(1)
  expect(failed.ok, 'control: the first checkpoint failed').toBe(false)
  expect(turnAfterFirst, 'control: the turn was restored before the refusal').toBe('turn-a')
  expect(second.ok, 'control: the second checkpoint succeeded').toBe(true)
  expect(failed.reason ?? '', 'the owner write\'s error is reported, not the restore\'s').toContain('ledger changed during session switch')
  expect(snapshots.filter(s => s.session_id === OTHER && s.turn_id === 'turn-a'), 'A\'s turn published under B').toEqual([])
})

test('the restore\'s own publish carries the previous owner\'s restored turn', async ($, on) => {
  const clearTurn = holdSet(on, 'turn', isClearedTurn)
  const state = previousOwnerState(on)
  let current = OTHER
  on('session.id', () => ({ value: current }))
  const snapshots = recordSnapshots(on)
  const clearHeld = clearTurn.arm()
  const first = checkpointUnder($)
  await clearHeld
  addRowToLedgerOfA(state)
  // The session id answers A from here on, so the restore's publish passes the rows-owner check.
  current = SESSION
  clearTurn.hold.release()
  const failed = checkpointResult(await first)
  expect(clearTurn.hold.fired, 'control: the clear\'s turn write was held once').toBe(1)
  expect(failed.ok, 'control: the checkpoint failed').toBe(false)
  expect(state.turn.value.currentId, 'control: the turn was restored').toBe('turn-a')
  expect(snapshots.at(-1), 'the restore\'s publish carries A\'s turn, receipt and input').toMatchObject({
    session_id: SESSION, turn_id: 'turn-a', response: { request_id: RESPONSE.request_id }, inputs: [{ id: 7 }] })
})

// A same-session resume to A moves the epoch without clearing anything, so it does not end a restore of A's state: the restore stops
// only when another clear has started since its own. Both cases hold the resume on its first ledger read, after its first epoch move.
test('a same-session resume during the restore still puts the previous owner\'s state back', async ($, on) => {
  const clearTurn = holdSet(on, 'turn', isClearedTurn)
  const restoreRead = holdRead(on, 'turn', { beforeServing: true })
  const resumeRead = holdRead(on, 'ledger', { beforeServing: true })
  const state = previousOwnerState(on)
  on('classic.SessionStart', () => ({}))
  let current = OTHER
  on('session.id', () => ({ value: current }))
  const snapshots = recordSnapshots(on)
  // 1. The save's clear is held on its turn write, and A's ledger changes, so the owner write's stale check will refuse.
  const clearHeld = clearTurn.arm()
  const first = checkpointUnder($)
  await clearHeld
  addRowToLedgerOfA(state)
  // 2. The clear finishes and the owner write fails; the restore's first read, of the turn, is held.
  const restoreHeld = restoreRead.arm()
  clearTurn.hold.release()
  await restoreHeld
  // 3. A resume to A starts during that hold and is held on its first ledger read.
  current = SESSION
  const resumeHeld = resumeRead.arm()
  const resume = $.classic.SessionStart({ source: 'resume', session_id: SESSION } as never)
  await resumeHeld
  restoreRead.hold.release()
  const failed = checkpointResult(await first)
  resumeRead.hold.release()
  await resume
  expect(failed.ok, 'control: the first checkpoint failed').toBe(false)
  expect(failed.reason, 'control: the stale ledger check refused the owner write').toContain('ledger changed during session switch')
  expect(restoreRead.hold.fired, 'control: the restore\'s turn read was held once').toBe(1)
  expect(resumeRead.hold.fired, 'control: the resume\'s ledger read was held once').toBe(1)
  expect(state.ledger.value.session_id, 'control: A still owns the rows').toBe(SESSION)
  expect(state.durability.value.memorySession, 'control: the memory owner is still A').toBe(SESSION)
  expect(state.turn.value, 'A\'s whole turn is put back, response receipt included').toEqual(turnOfA())
  expect(state.activity.value, 'A\'s activity is put back').toEqual(workingActivity())
  expect(state.pending.value.inputs, 'A\'s pending input is put back').toEqual([INPUT_OF_A])
  await $.classic.Stop(stopPayload(SESSION))
  expect(snapshots.at(-1), 'a publish under A carries the turn, the response receipt and the input').toMatchObject({
    session_id: SESSION, turn_id: 'turn-a', response: { request_id: RESPONSE.request_id }, inputs: [{ id: 7 }] })
})

test('a same-session resume between restore writes restores all three', async ($, on) => {
  const clearTurn = holdSet(on, 'turn', isClearedTurn)
  const restoreTurn = holdSet(on, 'turn', isTurnOfA)
  const resumeRead = holdRead(on, 'ledger', { beforeServing: true })
  const state = previousOwnerState(on)
  on('classic.SessionStart', () => ({}))
  let current = OTHER
  on('session.id', () => ({ value: current }))
  const snapshots = recordSnapshots(on)
  const clearHeld = clearTurn.arm()
  const first = checkpointUnder($)
  await clearHeld
  addRowToLedgerOfA(state)
  // The restore's turn write is held before it lands; the resume to A starts then, so the restore's activity and pending writes follow it.
  const restoreHeld = restoreTurn.arm()
  clearTurn.hold.release()
  await restoreHeld
  current = SESSION
  const resumeHeld = resumeRead.arm()
  const resume = $.classic.SessionStart({ source: 'resume', session_id: SESSION } as never)
  await resumeHeld
  restoreTurn.hold.release()
  const failed = checkpointResult(await first)
  resumeRead.hold.release()
  await resume
  expect(failed.ok, 'control: the first checkpoint failed').toBe(false)
  expect(failed.reason, 'control: the stale ledger check refused the owner write').toContain('ledger changed during session switch')
  expect(restoreTurn.hold.fired, 'control: the restore\'s turn write was held once').toBe(1)
  expect(resumeRead.hold.fired, 'control: the resume\'s ledger read was held once').toBe(1)
  expect(state.ledger.value.session_id, 'control: A still owns the rows').toBe(SESSION)
  expect(state.turn.value, 'A\'s whole turn is restored').toEqual(turnOfA())
  expect(state.activity.value, 'A\'s activity is restored with its turn').toEqual(workingActivity())
  expect(state.pending.value.inputs, 'A\'s pending input is restored with its turn').toEqual([INPUT_OF_A])
  await $.classic.Stop(stopPayload(SESSION))
  expect(snapshots.at(-1), 'a publish under A carries the turn and the input').toMatchObject({ session_id: SESSION, turn_id: 'turn-a', inputs: [{ id: 7 }] })
})

// The save's catch resets the clear record only while it is still this save's clear. A switch to B that clears after the save's owner write
// failed and before the catch's reset sets its own record, and a later save under B skips its second clear because of it.
test('a switch that clears during the save\'s catch keeps its own clear record', async ($, on) => {
  const clearTurn = holdSet(on, 'turn', isClearedTurn)
  const ownerWriteRead = holdRead(on, 'ledger')
  const catchRead = holdRead(on, 'ledger')
  const lease: { leaseFailure?: string } = {}
  const state = previousOwnerState(on, lease)
  on('classic.SessionStart', () => ({}))
  on('session.id', () => ({ value: OTHER }))
  // 1. The save's clear is held on its turn write, and A's ledger changes, so the owner write's stale check will refuse.
  const clearHeld = clearTurn.arm()
  const first = checkpointUnder($)
  await clearHeld
  addRowToLedgerOfA(state)
  // 2. The clear finishes; the owner write's ledger read is held, and then the catch's own ledger read.
  const ownerWriteHeld = ownerWriteRead.arm()
  clearTurn.hold.release()
  await ownerWriteHeld
  const catchHeld = catchRead.arm()
  ownerWriteRead.hold.release()
  await catchHeld
  // 3. A switch to B starts during the catch's hold and finishes its clear; its writer lease is then refused.
  const pendingWrites = state.pending.writes.length
  lease.leaseFailure = 'lease helper unavailable'
  const resume = $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  await waitFor(() => state.pending.writes.length > pendingWrites)
  await new Promise<void>(resolve => timers.setTimeout(resolve, 0))
  catchRead.hold.release()
  const failed = checkpointResult(await first)
  await resume
  const turnAfterSwitch = state.turn.value.currentId
  const switchReason = state.durability.value.reason
  // 4. B starts a turn of its own, and a second save under B must not clear it again: the switch's record is still standing.
  state.turn.value = turnOf('turn-b')
  lease.leaseFailure = undefined
  const second = checkpointResult(await checkpointUnder($))
  expect(ownerWriteRead.hold.fired, 'control: the owner write\'s ledger read was held once').toBe(1)
  expect(catchRead.hold.fired, 'control: the catch\'s ledger read was held once').toBe(1)
  expect(failed.ok, 'control: the first checkpoint failed').toBe(false)
  expect(failed.reason, 'control: the stale ledger check refused the owner write').toContain('ledger changed during session switch')
  expect(state.pending.writes.length, 'control: the switch cleared the pending inputs during the hold').toBeGreaterThan(pendingWrites)
  expect(turnAfterSwitch, 'control: the restore left the switch\'s clear alone').toBeNull()
  expect(switchReason, 'control: the switch failed after its clear').toContain('lease helper unavailable')
  expect(second.ok, 'control: the second checkpoint succeeded').toBe(true)
  expect(state.ledger.value.session_id, 'control: the second save handed the rows to B').toBe(OTHER)
  expect(state.turn.value.currentId, 'B\'s own turn survives the second save').toBe('turn-b')
})

// The save's clear runs inside the recovery path: it commits the turn before its activity and pending writes, so a refused write
// there puts back what the clear already took, with the original error reported. A save under another session cleared nothing of A's.
for (const refused of ['activity', 'pending'] as const) {
  test(`a refused ${refused} write during a save's clear keeps the previous owner's turn`, async ($, on) => {
    const refusals = { count: 0 }
    on('state.set', { plugin: 'track', key: [refused] }, (_, e, next) => {
      const isCleared = refused === 'activity' ? (e.value as Activity).isWorking === false : (e.value as Pending).inputs.length === 0
      if (!isCleared || refusals.count > 0) return next(e)
      refusals.count++
      return { deny: `${refused} write refused` }
    })
    const state = previousOwnerState(on)
    let current = OTHER
    on('session.id', () => ({ value: current }))
    const snapshots = recordSnapshots(on)
    const saved = checkpointResult(await checkpointUnder($))
    expect(refusals.count, `control: the clear's ${refused} write was refused once`).toBe(1)
    expect(saved.ok, 'control: the checkpoint reported failure').toBe(false)
    expect(saved.reason ?? '', 'control: the checkpoint reports the refusal').toContain(`${refused} write refused`)
    expect(state.ledger.value.session_id, 'the ledger still names A').toBe(SESSION)
    expect(state.durability.value.memorySession, 'the memory owner is still A').toBe(SESSION)
    expect(state.turn.value, 'A\'s whole turn is kept, response receipt included').toEqual(turnOfA())
    expect(state.activity.value, 'A\'s activity is kept').toEqual(workingActivity())
    expect(state.pending.value.inputs, 'A\'s pending input is kept').toEqual([INPUT_OF_A])
    current = SESSION
    await $.classic.Stop(stopPayload(SESSION))
    expect(snapshots.at(-1), 'a later publish under A carries the turn, the receipt and the input').toMatchObject({
      session_id: SESSION, turn_id: 'turn-a', response: { request_id: RESPONSE.request_id }, inputs: [{ id: 7 }] })
  })
}

// A failed switch to B leaves its clear record. New work by A (a prompt through ensureOwner's fast path, or a main-thread turn.start)
// moves no epoch, so it must drop the record itself: the next save under B then clears instead of publishing A's new work as B's.
type SnapshotWithInputs = Snapshot & { inputs?: Array<{ id: number }> }
const saveUnderOtherAfterWorkOfA = async ($: Engine, on: On, work: () => Promise<void>) => {
  const lease: { leaseFailure?: string } = { leaseFailure: 'lease helper unavailable' }
  const state = previousOwnerState(on, lease)
  let current = OTHER
  on('session.id', () => ({ value: current }))
  on('classic.SessionStart', () => ({}))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  const snapshots = recordSnapshots(on)
  // 1. The switch to B clears, then its writer lease is refused: the clear record names B at the epoch it left.
  await $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  const failedSwitch = state.durability.value.reason
  const turnAfterFailedSwitch = state.turn.value.currentId
  // 2. A is the session again and does new work.
  current = SESSION
  lease.leaseFailure = undefined
  await work()
  const turnAfterWork = state.turn.value.currentId
  const inputsAfterWork = state.pending.value.inputs.length
  // 3. A tokenless save under B.
  current = OTHER
  const saved = checkpointResult(await checkpointUnder($))
  expect(failedSwitch, 'control: the switch to B failed').toContain('lease helper unavailable')
  expect(turnAfterFailedSwitch, 'control: the failed switch cleared the turn').toBeNull()
  expect(saved.ok, 'control: the save under B succeeded').toBe(true)
  expect(state.ledger.value.session_id, 'control: the save handed the rows to B').toBe(OTHER)
  expect(snapshots.filter((s: SnapshotWithInputs) => s.session_id === OTHER && (s.turn_id === 'turn-a2' || (s.inputs ?? []).length > 0)), 'A\'s new work published under B').toEqual([])
  expect(state.turn.value.currentId, 'the save cleared A\'s new turn').toBeNull()
  expect(state.pending.value.inputs, 'the save cleared A\'s new input').toEqual([])
  return { turnAfterWork, inputsAfterWork }
}

test('a prompt from the previous owner after a failed switch makes a later save clear', async ($, on) => {
  const seen = await saveUnderOtherAfterWorkOfA($, on, async () => {
    await $.prompt.submit({ text: 'Why is this duplicated?', origin: { kind: 'composer' } } as never)
  })
  expect(seen.inputsAfterWork, 'control: A\'s prompt was admitted').toBe(1)
})

test('a turn started by the previous owner after a failed switch makes a later save clear', async ($, on) => {
  const seen = await saveUnderOtherAfterWorkOfA($, on, async () => {
    await $.turn.start({ text: 'next', turnId: 'turn-a2' } as never)
  })
  expect(seen.turnAfterWork, 'control: A\'s turn started').toBe('turn-a2')
})

// The restore writes back only the atoms the clear reached, so a refused atom's compare-and-set callback, which already captured A's value, never
// writes it back over a value another writer set while the catch awaits. One variant per atom: the clear's write of that atom is refused, the
// atom is set to its cleared value during the catch's ledger read (as another writer would), and the restore must leave it as the gap set it.
// Removing one atom's `if (cleared.wrote.X)` guard fails that atom's variant only.
type OwnerState = ReturnType<typeof previousOwnerState>
const CLEARED_TURN = { currentId: null, gatedTurnId: null }
const GAP_CASES = {
  turn: {
    isCleared: isClearedTurn,
    setGap: (state: OwnerState) => { state.turn.value = CLEARED_TURN as Turn },
    atEnd: (state: OwnerState): unknown => state.turn.value,
    gap: CLEARED_TURN as unknown,
    // The clear stopped at its first write, so nothing else was touched.
    expectClearReach: (state: OwnerState) => {
      expect(state.activity.value, 'control: the clear never reached the activity').toEqual(workingActivity())
      expect(state.pending.value.inputs, 'control: the clear never reached the pending inputs').toEqual([INPUT_OF_A])
    },
  },
  activity: {
    isCleared: (value: unknown) => (value as Activity).isWorking === false,
    setGap: (state: OwnerState) => { state.activity.value = idle() },
    atEnd: (state: OwnerState): unknown => state.activity.value,
    gap: idle() as unknown,
    expectClearReach: (state: OwnerState) => expect(state.turn.value, 'control: the turn the clear wrote is restored').toEqual(turnOfA()),
  },
  pending: {
    isCleared: (value: unknown) => (value as Pending).inputs.length === 0,
    setGap: (state: OwnerState) => { state.pending.value = { ...state.pending.value, inputs: [] } },
    atEnd: (state: OwnerState): unknown => state.pending.value.inputs,
    gap: [] as unknown,
    expectClearReach: (state: OwnerState) => expect(state.turn.value, 'control: the turn the clear wrote is restored').toEqual(turnOfA()),
  },
}
for (const atom of ['turn', 'activity', 'pending'] as const) {
  const gapCase = GAP_CASES[atom]
  test(`a refused ${atom} clear write never restores over a value set during the gap`, async ($, on) => {
    const gate = holdRead(on, 'ledger')
    let onRefused!: (armed: Promise<void>) => void
    const refused = new Promise<Promise<void>>(resolve => { onRefused = resolve })
    const refusals = { count: 0 }
    on('state.set', { plugin: 'track', key: [atom] }, (_, e, next) => {
      if (!gapCase.isCleared(e.value) || refusals.count > 0) return next(e)
      refusals.count++
      onRefused(gate.arm())
      return { deny: `${atom} write refused` }
    })
    const state = previousOwnerState(on)
    on('session.id', () => ({ value: OTHER }))
    let settled = false
    const run = checkpointUnder($)
    void run.then(() => { settled = true }, () => { settled = true })
    await (await refused)
    gapCase.setGap(state)
    const settledWhenSet = settled
    gate.hold.release()
    const saved = checkpointResult(await run)
    expect(refusals.count, `control: the clear's ${atom} write was refused once`).toBe(1)
    expect(settledWhenSet, 'control: the checkpoint had not settled when the gap value was set').toBe(false)
    expect(saved.ok, 'control: the checkpoint reported failure').toBe(false)
    expect(saved.reason ?? '', 'control: the checkpoint reports the refusal').toContain(`${atom} write refused`)
    gapCase.expectClearReach(state)
    expect(gapCase.atEnd(state), `the ${atom} value set during the gap is not written back over`).toEqual(gapCase.gap)
  })
}

// The record's own session keeps its turn: B's real main-thread turn.start must not drop the record B's failed switch left, or B's own save clears B's turn.
test('the record\'s own session keeps its turn through a real turn.start', async ($, on) => {
  const lease: { leaseFailure?: string } = { leaseFailure: 'lease helper unavailable' }
  const state = previousOwnerState(on, lease)
  on('session.id', () => ({ value: OTHER }))
  on('classic.SessionStart', () => ({}))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  const failedSwitch = state.durability.value.reason
  lease.leaseFailure = undefined
  await $.turn.start({ text: 'b', turnId: 'turn-b' } as never)
  const turnAfterStart = state.turn.value.currentId
  const saved = checkpointResult(await checkpointUnder($))
  expect(failedSwitch, 'control: the switch to B failed on the lease').toContain('lease helper unavailable')
  expect(turnAfterStart, 'control: turn.start ran on the main thread with turn-b').toBe('turn-b')
  expect(saved.ok, 'control: the save under B succeeded').toBe(true)
  expect(state.ledger.value.session_id, 'control: the save handed the rows to B').toBe(OTHER)
  expect(state.turn.value.currentId, 'B\'s own turn survives its own save').toBe('turn-b')
})

// A read-only request selects the owner but is not new work: after a failed switch to B, A's /track order, /track status or lookup_rows
// must keep the record the switch left, or B's own save clears B's turn (Codex's LOW on d08313f). Each request runs through its real entry point.
const READ_ONLY_REQUESTS = {
  '/track order': async ($: Engine) => JSON.parse((await $.command.run({ command: 'track', args: 'order' } as never)).text ?? '{}').ok === true,
  '/track status': async ($: Engine) => ((await $.command.run({ command: 'track', args: 'status' } as never)).text ?? '').startsWith('track: 1 questions (1 open)'),
  'lookup_rows': async ($: Engine) => JSON.parse(String((await $.tool.call({ tool: 'mcp__track__lookup_rows', tool_use_id: 'lookup-a' } as never)).result)).ok === true,
}
for (const [request, run] of Object.entries(READ_ONLY_REQUESTS)) {
  test(`a read-only ${request} after a failed switch keeps the record's own turn`, async ($, on) => {
    const lease: { leaseFailure?: string } = { leaseFailure: 'lease helper unavailable' }
    const state = previousOwnerState(on, lease)
    let current = OTHER
    on('session.id', () => ({ value: current }))
    on('classic.SessionStart', () => ({}))
    on('turn.start', (_, e) => ({ turnId: e.turnId }))
    await $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
    const failedSwitch = state.durability.value.reason
    lease.leaseFailure = undefined
    await $.turn.start({ text: 'b', turnId: 'turn-b' } as never)
    const turnAfterStart = state.turn.value.currentId
    current = SESSION
    const answered = await run($)
    current = OTHER
    const saved = checkpointResult(await checkpointUnder($))
    expect(failedSwitch, 'control: the switch to B failed on the lease').toContain('lease helper unavailable')
    expect(turnAfterStart, 'control: turn.start ran on the main thread with turn-b').toBe('turn-b')
    expect(answered, `control: ${request} answered under A`).toBe(true)
    expect(saved.ok, 'control: the save under B succeeded').toBe(true)
    expect(state.ledger.value.session_id, 'control: the save handed the rows to B').toBe(OTHER)
    expect(state.turn.value.currentId, 'B\'s own turn survives A\'s read-only request and its own save').toBe('turn-b')
  })
}

// Stages a failed switch to B, B's own turn, one slash-command request run under a chosen session (default A), then a tokenless save under B.
// Callers: a typed /track or built-in command (command.run, read-only for /track order and /track status, then prompt.submit; no main-loop work, so
// the record is kept), a typed skill command (reaches the model, so it still drops the record) and a subagent's slash prompt (run under B).
const stageCommandAfterFailedSwitch = async ($: Engine, on: On, commands: Array<{ name: string; source: 'builtin' | 'plugin' }>, request: ($: Engine) => Promise<{ answered?: boolean; passedThrough: boolean }>, runsUnder = SESSION) => {
  const lease: { leaseFailure?: string } = { leaseFailure: 'lease helper unavailable' }
  const state = previousOwnerState(on, lease)
  let current = OTHER
  on('session.id', () => ({ value: current }))
  on('classic.SessionStart', () => ({}))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.list', () => ({ value: commands.map(c => ({ name: c.name, description: c.name, source: c.source })) }))
  await $.classic.SessionStart({ source: 'resume', session_id: OTHER } as never)
  const failedSwitch = state.durability.value.reason
  lease.leaseFailure = undefined
  await $.turn.start({ text: 'b', turnId: 'turn-b' } as never)
  const turnAfterStart = state.turn.value.currentId
  current = runsUnder
  const { answered, passedThrough } = await request($)
  current = OTHER
  const saved = checkpointResult(await checkpointUnder($))
  expect(failedSwitch, 'control: the switch to B failed on the lease').toContain('lease helper unavailable')
  expect(turnAfterStart, 'control: turn.start ran on the main thread with turn-b').toBe('turn-b')
  if (answered !== undefined) expect(answered, 'control: the typed command was answered under A').toBe(true)
  expect(passedThrough, 'control: the slash prompt was passed through, not dropped').toBe(true)
  expect(saved.ok, 'control: the save under B succeeded').toBe(true)
  expect(state.ledger.value.session_id, 'control: the save handed the rows to B').toBe(OTHER)
  return state
}
const submitTyped = async ($: Engine, text: string) => {
  const result = await $.prompt.submit({ text, origin: { kind: 'composer' } } as never) as { text?: string; drop?: string }
  return result.drop === undefined && result.text === text
}
const TYPED_COMMANDS = {
  '/track order': async ($: Engine) => {
    const answered = await READ_ONLY_REQUESTS['/track order']($)
    return { answered, passedThrough: await submitTyped($, '/track order') }
  },
  '/track status': async ($: Engine) => {
    const answered = await READ_ONLY_REQUESTS['/track status']($)
    return { answered, passedThrough: await submitTyped($, '/track status') }
  },
  '/help': async ($: Engine) => ({ passedThrough: await submitTyped($, '/help') }),
}
for (const [command, typed] of Object.entries(TYPED_COMMANDS)) {
  test(`a read-only typed ${command} after a failed switch keeps the record's own turn`, async ($, on) => {
    const state = await stageCommandAfterFailedSwitch($, on, [{ name: 'help', source: 'builtin' }], typed)
    expect(state.turn.value.currentId, 'B\'s own turn survives A\'s typed command and its own save').toBe('turn-b')
  })
}

test('a typed skill command from the previous owner after a failed switch makes a later save clear', async ($, on) => {
  const state = await stageCommandAfterFailedSwitch($, on, [{ name: 'shipit', source: 'plugin' }], async $ => ({ passedThrough: await submitTyped($, '/shipit') }))
  expect(state.turn.value.currentId, 'A\'s slash command reached the model, so the save cleared the turn').toBeNull()
})

// A subagent's slash prompt carries agentId, takes no owner token and does not describe the main turn: it must not drop the record (Codex's LOW on 04f2073).
test('a subagent\'s skill command after a failed switch keeps the record\'s own turn', async ($, on) => {
  const state = await stageCommandAfterFailedSwitch($, on, [{ name: 'shipit', source: 'plugin' }], async $ => {
    const result = await $.prompt.submit({ text: '/shipit', agentId: 'agent-1', origin: { kind: 'composer' } } as never) as { text?: string; drop?: string }
    return { passedThrough: result.drop === undefined && result.text === '/shipit' }
  }, OTHER)
  expect(state.turn.value.currentId, 'a subagent\'s slash command does not describe the main turn, so the record and B\'s turn survive').toBe('turn-b')
})
