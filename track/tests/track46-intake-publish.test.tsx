// TRACK-46: the command hook (stop-gate.py) reads the gate snapshot published before Stop, so every
// pending-input write in prompt intake and in the tool path must republish. Each case pins that entry snapshot.
import { expect, mock, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore, seenOf, trackPrompt } from './kit'
import type { Engine, On } from './kit'
import type { Ledger, Pending, Step } from '../types'

const watch = (on: On) => {
  const gate = { text: '{}' }
  on('env.set', { name: /^TRACK_GATE_SNAPSHOT$/ }, (_, e) => { gate.text = String(e.value); return { value: {} } })
  return gate
}
const reasons = (text: string) => ((JSON.parse(text) as { inputs?: Array<{ reason: string }> }).inputs ?? []).map(r => r.reason)
// The entry snapshot is read before Stop runs; the module itself must still return no block.
const entryReasons = async ($: Engine, gate: { text: string }) => {
  const entry = gate.text
  expect((await $.classic.Stop({ stop_hook_active: false } as never) as { block?: string }).block).toBeUndefined()
  return reasons(entry)
}

test('a prompt dropped by a refused rewind save is not left in the entry snapshot', async ($, on) => {
  const old = { id: 1, head: 'Old question', at: 1, turnId: 'old', status: 'open', trackedBy: 'old-call' }
  blobPool(on)
  const initial = { ...EMPTY, nextQuestionId: 2, questions: [old] }
  atomStore(on, 'ledger', initial)
  atomStore(on, 'seen', seenOf(initial))
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const pending = atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  const store = pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: initial } })
  on('session.id', () => ({ value: SESSION }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  on('session.messages', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  const gate = watch(on)
  store.faults.write = 'rewind store unavailable'
  await trackPrompt($, 'status')
  const second = await $.prompt.submit({ text: 'why is the deploy red?', wait: false, origin: { kind: 'composer' }, turnId: 'new' } as never) as { drop?: string }
  expect(second.drop).toBeDefined()
  expect(pending.value.inputs).toEqual([])
  // The drop's own publish: the entry snapshot carries the epoch minted at admission, and no input.
  expect(pending.value.epoch).toBeDefined()
  expect(JSON.parse(gate.text).input_epoch).toBe(pending.value.epoch)
  expect(await entryReasons($, gate)).toEqual([])
})

const ASKED = 'how was 154 fixed?'
const coverageFixture = (on: On) => {
  mock.clock(on)
  atomStore(on, 'ledger', { ...EMPTY, nextQuestionId: 2, questions: [{ id: 1, head: ASKED, at: 1, turnId: 'turn-0', status: 'open' }] })
  atomStore(on, 'turn', { currentId: 'turn-1', gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  atomStore(on, 'activity', { isWorking: false, agentCalls: [], askCalls: [], background: [], tasks: [] })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('classic.Stop', () => ({}))
  on('session.id', () => ({ value: SESSION }))
  on('command.list', () => ({ value: [{ name: 'compact', description: 'compact', source: 'builtin' as const }] }))
  return watch(on)
}
const trackAsked = async ($: Engine) => {
  const ran = await $.tool.call({ tool: 'mcp__track__track_question', summary: ASKED, tool_use_id: 'toolu_q' } as never) as { result?: unknown }
  expect(String(ran.result)).toContain('Already tracked as Q1')
}

test('an Already tracked question covers the prompt in the entry snapshot', async ($, on) => {
  const gate = coverageFixture(on)
  await $.prompt.submit({ text: ASKED, origin: { kind: 'composer' } } as never)
  await $.turn.start({ text: ASKED, turnId: 'turn-2' } as never)
  await trackAsked($)
  expect(await entryReasons($, gate)).toEqual([])
})

test('an Already tracked question covers a mid-turn prompt in the entry snapshot', async ($, on) => {
  const gate = coverageFixture(on)
  await $.prompt.submit({ text: ASKED, origin: { kind: 'composer' }, turnId: 'turn-1' } as never)
  await trackAsked($)
  expect(await entryReasons($, gate)).toEqual([])
})

const REQUEST = 'Can you continue the existing work?'
const ACTIVE: Step = { id: 'plan:1', source: 'plan', subject: 'Original work', status: 'in_progress', startedAt: 100, activeTurnId: 'turn-2' }

test('a reused mark_step covers the request in the entry snapshot', async ($, on) => {
  mock.clock(on)
  atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1, steps: [{ ...ACTIVE }] })
  const pending = atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'turn', { currentId: 'turn-1', gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'activity', { isWorking: false, agentCalls: [], askCalls: [], background: [], tasks: [] })
  atomStore(on, 'scroll', { questions: null, steps: null })
  pluginStore(on)
  logs(on)
  on('session.id', () => ({ value: SESSION }))
  on('env.get', { name: /^(?!(?:CLAUDE_CONFIG_DIR|HOME)$)/ }, () => ({ value: undefined }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('classic.Stop', () => ({}))
  on('command.list', () => ({ value: [{ name: 'compact', description: 'compact', source: 'builtin' as const }] }))
  const gate = watch(on)
  blobPool(on)
  await $.prompt.submit({ text: REQUEST, origin: { kind: 'composer' } } as never)
  await $.turn.start({ text: REQUEST, turnId: 'turn-2' } as never)
  await $.tool.call({ tool: 'mcp__track__mark_step', tool_use_id: 'mark-call', id: 'plan:1', status: 'in_progress', source_text: REQUEST } as never)
  expect(pending.value.inputs[0]?.covered).toBe('steps')
  expect(await entryReasons($, gate)).toEqual([])
})

// The error and owner-change exits of prompt intake: the entry snapshot follows the admitted input
// only while its owner is current.
const MID_TURN = 'why is the deploy red?'
const midTurnFixture = (on: On, messages: () => unknown | Promise<unknown>, stamped = true) => {
  const old = { id: 1, head: 'Old question', at: 1, turnId: 'old', status: 'open', trackedBy: 'old-call' }
  blobPool(on)
  // A stamped ledger names its owner, so another session's first event switches it; an unstamped one does not.
  const initial = { ...EMPTY, ...(stamped && { session_id: SESSION }), nextQuestionId: 2, questions: [old] }
  atomStore(on, 'ledger', initial)
  atomStore(on, 'seen', seenOf(initial))
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  pluginStore(on, stamped ? { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: initial } } : {})
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  on('session.messages', async () => ({ value: await messages() as never }))
  on('classic.Stop', () => ({}))
  return { gate: watch(on), lines: logs(on) }
}
const submitMidTurn = ($: Engine) => $.prompt.submit({ text: MID_TURN, wait: false, origin: { kind: 'composer' }, turnId: 'new' } as never) as Promise<{ text?: string; drop?: string }>

test('an error after admission still publishes the admitted prompt', async ($, on) => {
  on('session.id', () => ({ value: SESSION }))
  const { gate } = midTurnFixture(on, () => { throw new Error('transcript unreadable') })
  // The engine passes the prompt through after the failure; the admitted input must still reach the snapshot.
  const result = await submitMidTurn($)
  expect(result.text).toBe(MID_TURN)
  expect(result.drop).toBeUndefined()
  const seen = await entryReasons($, gate)
  expect(seen).toHaveLength(1)
  expect(seen[0]).toContain(MID_TURN)
})

test('an owner change during intake publishes nothing and records no snapshot failure', async ($, on) => {
  const OTHER = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
  let current = SESSION
  on('session.id', () => ({ value: current }))
  const after = { switched: undefined as string | undefined }
  const { gate, lines } = midTurnFixture(on, async () => {
    // The rewind step reads the transcript after admission: another session takes the rows here.
    current = OTHER
    await $.tool.call({ tool: 'mcp__track__lookup_rows', tool_use_id: 'switch-call' } as never)
    after.switched = gate.text
    return []
  })
  const result = await submitMidTurn($)
  expect(after.switched, 'control: the other session took the rows during intake').toBeDefined()
  expect(result.text).toBe(MID_TURN)
  expect(gate.text).toBe(after.switched)
  expect(lines.filter(line => line.includes('Stop snapshot unavailable'))).toEqual([])
  expect(lines).toContain('track: prompt input not recorded: session owner changed during the call.')
  expect(lines.filter(line => line.includes('Stop snapshot not published'))).toEqual([])
})

const diagnoseBundle = (r: Record<string, unknown>): { ring?: unknown } | undefined => {
  if (typeof r.result !== 'string') return undefined
  try { return JSON.parse(r.result) } catch { return undefined }
}

test('an unowned takeover during intake records no snapshot failure', async ($, on) => {
  const OTHER = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
  let current = SESSION
  on('session.id', () => ({ value: current }))
  const durability = atomStore<{ isUnsaved: boolean; reason: string; memorySession?: string }>(on, 'durability', { isUnsaved: false, reason: '' })
  const { gate, lines } = midTurnFixture(on, async () => {
    // The ledger names no owner: another session takes the rows here without a switch, so the
    // finally guard passes and publishGate itself stops at its session check.
    current = OTHER
    await $.tool.call({ tool: 'mcp__track__lookup_rows', tool_use_id: 'switch-call' } as never)
    return []
  }, false)
  const result = await submitMidTurn($)
  expect(result.text).toBe(MID_TURN)
  expect(result.drop).toBeUndefined()
  expect(lines.filter(line => line.includes('Stop snapshot unavailable'))).toEqual([])
  expect(lines).toContain('track: Stop snapshot not published: session owner changed')
  expect(gate.text).toBe('{}')
  // The ring is read as the new owner: a skipped publish must not leave a snapshot failure there.
  // diagnose answers only an admitted owner; with no ledger owner that is the session the durability record names.
  durability.value = { ...durability.value, memorySession: OTHER }
  const bundle = diagnoseBundle(await $.tool.call({ tool: 'mcp__track__diagnose', tool_use_id: 'diag-call' } as never) as Record<string, unknown>)
  expect(Array.isArray(bundle?.ring), 'control: the diagnose bundle was read').toBe(true)
  expect((bundle?.ring as Array<{ code: string }>).filter(entry => entry.code === 'stop.snapshot_unavailable')).toEqual([])
})

test('a recorded main-turn edit republishes with ledger and pending unchanged', async ($, on) => {
  mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1 })
  const pending = atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'turn', { currentId: 'turn-1', gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'activity', { isWorking: true, agentCalls: [], askCalls: [], background: [], tasks: [] })
  atomStore(on, 'scroll', { questions: null, steps: null })
  pluginStore(on)
  logs(on)
  on('session.id', () => ({ value: SESSION }))
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'fixture success' }))
  on('classic.Stop', () => ({}))
  const gate = watch(on)
  const candidates = () => ((JSON.parse(gate.text) as { candidates?: Array<{ kind: string }> }).candidates ?? []).map(row => row.kind)
  const before = { ledger: JSON.stringify(ledger.value), pending: JSON.stringify(pending.value) }
  await $.tool.call({ tool: 'Edit', tool_use_id: 'edit-call' } as never)
  expect({ ledger: JSON.stringify(ledger.value), pending: JSON.stringify(pending.value) }, 'the edit changes neither atom').toEqual(before)
  // Read before any Stop: only the edit's own record can have published this candidate.
  expect(candidates()).toEqual(['untracked_edit'])
  expect(await entryReasons($, gate)).toEqual([])
})

test('a no-op mark_step after an edit republishes with ledger and pending unchanged', async ($, on) => {
  mock.clock(on)
  const step: Step = { id: 'plan:1', source: 'plan', subject: 'Finish the change', status: 'pending' }
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, session_id: SESSION, v: 1, steps: [step] })
  const pending = atomStore<Pending>(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'turn', { currentId: 'turn-1', gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'activity', { isWorking: true, agentCalls: [], askCalls: [], background: [], tasks: [] })
  atomStore(on, 'scroll', { questions: null, steps: null })
  pluginStore(on)
  logs(on)
  on('session.id', () => ({ value: SESSION }))
  on('tool.call', { tool: 'Edit' }, () => ({ result: 'fixture success' }))
  on('classic.Stop', () => ({}))
  const gate = watch(on)
  const candidates = () => ((JSON.parse(gate.text) as { candidates?: Array<{ kind: string }> }).candidates ?? []).map(row => row.kind)
  await $.tool.call({ tool: 'Edit', tool_use_id: 'edit-call' } as never)
  expect(candidates()).toEqual(['untracked_edit'])
  const before = { ledger: JSON.stringify(ledger.value), pending: JSON.stringify(pending.value) }
  await $.tool.call({ tool: 'mcp__track__mark_step', tool_use_id: 'mark-call', id: 'plan:1', status: 'pending' } as never)
  expect({ ledger: JSON.stringify(ledger.value), pending: JSON.stringify(pending.value) }, 'the mark changes neither atom').toEqual(before)
  // Read before any Stop: the mark's record covers the edit's step, and only a publish shows that.
  expect(candidates()).toEqual([])
  expect(await entryReasons($, gate)).toEqual([])
})
