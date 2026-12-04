// TRACK-46: a Stop snapshot is built from the ledger, the turn, the activity and the pending inputs. A session
// switch clears the last three before it writes the new owner, so a publish that read the turn before the
// ownership reads could carry A's turn evidence under B's session id. Both cases trigger a tokenless publish
// through classic.Stop, whose first durability read is the publish's own (stopEvent reads only turn and pending).
import { expect, test } from 'claude-code/testing'
import type { Activity, Ledger, Pending, Turn } from '../types'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore } from './kit'
import type { On, StateKey } from './kit'

const OTHER = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
type Snapshot = { session_id: string; turn_id: string | null; response?: { turn_id: string; request_id: string } }
const RESPONSE = { turn_id: 'turn-a', request_id: 'response-a', arrow_ids: [] as string[] }
const idle = (): Activity => ({ isWorking: false, agentCalls: [], askCalls: [], background: [], tasks: [] })
const turnOfA = (): Turn => ({ currentId: 'turn-a', gatedTurnId: null, eventOrder: 0,
  freshness: { turnId: 'turn-a', edits: [], bash: [], steps: [], completed: [], waiting: [], response: RESPONSE, held: [], nudged: [] } })
const stopPayload = (session: string) => ({ stop_hook_active: false, session_id: session }) as never
const timers = globalThis as unknown as { setTimeout: (run: () => void, ms: number) => unknown }
const STOP_SNAPSHOT_SKIP = 'track: Stop snapshot not published: session owner changed'

// Holds the first read of `key` after arm(), after taking its answer: the run keeps the value from before
// whatever the test does during the hold. arm() settles once that read is held; release() lets it return.
const holdRead = (on: On, key: StateKey) => {
  const hold = { fired: 0, onHeld: undefined as (() => void) | undefined, release: () => {} }
  on('state.get', { plugin: 'track', key: [key] }, async (_, e, next) => {
    const answer = await next(e)
    const held = hold.onHeld
    if (held === undefined) return answer
    hold.onHeld = undefined
    hold.fired++
    await new Promise<void>(resolve => { hold.release = resolve; held() })
    return answer
  })
  return { hold, arm: () => new Promise<void>(resolve => { hold.onHeld = resolve }) }
}

// A snapshot list of every TRACK_GATE_SNAPSHOT value set, in order.
const recordSnapshots = (on: On) => {
  const snapshots: Snapshot[] = []
  on('env.set', { name: /^TRACK_GATE_SNAPSHOT$/ }, (_, e) => { snapshots.push(JSON.parse(String(e.value)) as Snapshot); return { value: {} } })
  return snapshots
}

const noOther = (snapshots: Snapshot[]) => {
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
  noOther(snapshots)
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
  noOther(snapshots)
  expect(lines).toContain(STOP_SNAPSHOT_SKIP)
  expect(snapshots.at(-1), 'the switch\'s own publish followed').toMatchObject({ session_id: OTHER, turn_id: null })
})
