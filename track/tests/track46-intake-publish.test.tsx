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
  expect(await entryReasons($, gate)).toEqual([])
})

const ASKED = 'how was 154 fixed?'
const coverage = (on: On) => {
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
  const gate = coverage(on)
  await $.prompt.submit({ text: ASKED, origin: { kind: 'composer' } } as never)
  await $.turn.start({ text: ASKED, turnId: 'turn-2' } as never)
  await trackAsked($)
  expect(await entryReasons($, gate)).toEqual([])
})

test('an Already tracked question covers a mid-turn prompt in the entry snapshot', async ($, on) => {
  const gate = coverage(on)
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
