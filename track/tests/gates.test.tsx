import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import { SESSION } from './kit'
import type { StateKey } from './kit'
import type { FreshnessKind, Step, Turn } from '../types'
import { OPEN_LISTED } from '../hooks/prompt-context'
import { ANSWER } from '../hooks/track-state'

// Pins the two gates the model meets: the track_question tool (it mints a question) and the
// Stop gate (it holds a turn once while a question tracked in it is still open).
// The ledger and turn atoms are answered by state.get / state.set stand-ins that keep the
// last written value, so a second call in the same test sees the first call's write.

type On = Parameters<TestBody>[1]
type QuestionRow = { id: number; head: string; status: string; turnId: string | null; rowKey?: string; askedRequestId?: string; trackedBy?: string }
type LedgerRow = { nextQuestionId: number; questions: QuestionRow[] }

// One atom held in the test: every read sees the last write, and each write is recorded.
const store = <T,>(on: On, key: StateKey, initial: T) => {
  const held = { value: initial, version: 1, writes: [] as T[] }
  on('state.get', { plugin: 'track', key: [key] }, () => ({ value: { value: held.value, version: held.version } }))
  on('state.set', { plugin: 'track', key: [key] }, (_, e) => {
    held.value = e.value as T
    held.version += 1
    held.writes.push(e.value as T)

    return { value: { isSet: true as const, version: held.version } }
  })

  return held
}

const ledgerOf = (questions: QuestionRow[], nextQuestionId = questions.length + 1) => ({
  v: 1,
  nextQuestionId,
  prompts: [{ rowKey: 'row-1', requestId: 'request-1', turnId: 'turn-1', head: 'a prompt', at: 1000 }],
  questions,
  steps: [],
})

const open = (id: number, turnId: string | null = 'turn-1', status = 'open'): QuestionRow => ({ id, head: `question ${id}`, status, turnId })

// track_question

const track = ($: Parameters<TestBody>[0], input: Record<string, unknown>) =>
  $.tool.call({ tool: 'mcp__track__track_question', tool_use_id: 'toolu_a', ...input } as never)

const deniedText = (r: unknown): string | undefined => (r as { deny?: string }).deny

test('a subagent cannot track a question and nothing is written', async ($, on) => {
  const ledger = store(on, 'ledger', ledgerOf([], 3))
  const scroll = store(on, 'scroll', { questions: 2, steps: null })

  const r = await track($, { summary: 'is this the user’s question?', agentId: 'agent-1' })

  expect(deniedText(r)).toBeDefined()
  expect(ledger.writes).toHaveLength(0)
  expect(scroll.writes).toHaveLength(0)
})

test('an empty or whitespace summary is denied', async ($, on) => {
  const ledger = store(on, 'ledger', ledgerOf([], 3))
  store(on, 'turn', { currentId: 'turn-1', gatedTurnId: null })

  for (const summary of ['', '   ', '\n  \n', undefined]) {
    const r = await track($, summary === undefined ? {} : { summary })
    expect(deniedText(r)).toBeDefined()
  }
  expect(ledger.writes).toHaveLength(0)
})

test('a tracked question takes the next id, opens, and the result names it and mark_answered', async ($, on) => {
  const ledger = store<LedgerRow>(on, 'ledger', ledgerOf([open(6, 'turn-0', 'answered')], 7))
  store(on, 'turn', { currentId: 'turn-1', gatedTurnId: null })
  store(on, 'scroll', { questions: null, steps: null })

  const r = (await track($, { summary: 'what is the capital of Australia?' })) as { result?: unknown }

  expect(ledger.value.nextQuestionId).toBe(8)
  expect(ledger.value.questions.at(-1)).toMatchObject({ id: 7, status: 'open' })
  const text = String(r.result)
  expect(text).toMatch(/\bQ7\b/)
  expect(text).toContain('mcp__track__mark_answered')
})

test('a tracked question keeps its explicitly verified prompt source and tracking call', async ($, on) => {
  const ledger = store<LedgerRow>(on, 'ledger', ledgerOf([]))
  store(on, 'turn', { currentId: 'turn-1', gatedTurnId: null })
  store(on, 'scroll', { questions: null, steps: null })

  await track($, { summary: 'which row is this?', source_request_id: 'request-1' })

  expect(ledger.value.questions.at(-1)).toMatchObject({ rowKey: 'row-1', askedRequestId: 'request-1', trackedBy: 'toolu_a' })
})

// 2026-11-10 (Ohad: "Refuse over 90"): a long summary is no longer cut to 200 characters and
// saved; it is refused with its full length, and nothing is written.
test('a long summary is refused with its full length and nothing is saved', async ($, on) => {
  const ledger = store<LedgerRow>(on, 'ledger', ledgerOf([]))
  store(on, 'turn', { currentId: 'turn-1', gatedTurnId: null })
  store(on, 'scroll', { questions: null, steps: null })
  const long = 'x'.repeat(250)

  const result = await track($, { summary: long })

  expect(deniedText(result)).toContain('summary is 250 characters')
  expect(ledger.value.questions).toHaveLength(0)
})

test('only the first line of a multi-line summary is kept', async ($, on) => {
  const ledger = store<LedgerRow>(on, 'ledger', ledgerOf([]))
  store(on, 'turn', { currentId: 'turn-1', gatedTurnId: null })
  store(on, 'scroll', { questions: null, steps: null })

  await track($, { summary: 'the first line\nthe second line' })

  expect(ledger.value.questions.at(-1)?.head).toBe('the first line')
})

test('tracking a question makes the Questions region follow the newest again', async ($, on) => {
  store(on, 'ledger', ledgerOf([]))
  store(on, 'turn', { currentId: 'turn-1', gatedTurnId: null })
  const scroll = store(on, 'scroll', { questions: 4 as number | null, steps: 2 as number | null })

  await track($, { summary: 'scroll back to me?' })

  expect(scroll.value).toEqual({ questions: null, steps: 2 })
})

// The Stop gate

// The test's own classic.Stop hook is the bottom of the chain: it plays the settings hooks.
// TRACK-46 unit 3 step C: that command hook, stop-gate.py, is the only Stop decider. The module
// publishes the open list it decides on (TRACK_GATE_SNAPSHOT); test_stop_gate.py covers the block.
const stopWith = (on: On, questions: QuestionRow[], below: { block?: string } = {}) => {
  store(on, 'ledger', ledgerOf(questions))
  const turn = store(on, 'turn', { currentId: 'turn-1' as string | null, gatedTurnId: null as string | null })
  const env = new Map<string, string>()
  on('session.id', () => ({ value: SESSION }))
  on('env.get', (_, e) => ({ value: env.get(e.name) }))
  on('env.set', (_, e) => { env.set(e.name, String(e.value)); return { value: {} } })
  on('classic.Stop', () => below)

  return { turn, open: () => (JSON.parse(env.get('TRACK_GATE_SNAPSHOT') ?? '{}') as { open?: Array<{ id: number; head: string }> }).open }
}

const stop = ($: Parameters<TestBody>[0], fields: Record<string, unknown> = {}) =>
  $.classic.Stop({ stop_hook_active: false, ...fields } as never) as Promise<{ block?: string }>


test('a question tracked this turn and still open is published for the command hook; the module does not block', async ($, on) => {
  const gate = stopWith(on, [open(4)])

  const r = await stop($)

  expect(r.block).toBeUndefined()
  expect(gate.open()).toEqual([{ id: 4, head: 'question 4' }])
})

test('a second Stop in the same turn passes and the open question stays published', async ($, on) => {
  const gate = stopWith(on, [open(4)])

  const first = await stop($)
  const second = await stop($)

  expect(first.block).toBeUndefined()
  expect(gate.open()).toEqual([{ id: 4, head: 'question 4' }])
  expect(second.block).toBeUndefined()
})

test('an open question from an earlier turn does not block', async ($, on) => {
  stopWith(on, [open(4, 'turn-0')])

  expect((await stop($)).block).toBeUndefined()
})

test('an answered or deferred question from this turn does not block', async ($, on) => {
  stopWith(on, [open(4, 'turn-1', 'answered'), open(5, 'turn-1', 'deferred')])

  expect((await stop($)).block).toBeUndefined()
})

test('a block from the hooks below is returned as it is', async ($, on) => {
  const { turn } = stopWith(on, [open(4)], { block: 'a settings hook blocked' })

  expect((await stop($)).block).toBe('a settings hook blocked')
  expect(turn.writes).toHaveLength(0)
})

test('a Stop raised by a Stop hook does not block', async ($, on) => {
  stopWith(on, [open(4)])

  expect((await stop($, { stop_hook_active: true })).block).toBeUndefined()
})

test('a subagent Stop does not block', async ($, on) => {
  stopWith(on, [open(4)])

  expect((await stop($, { agent_id: 'agent-1' })).block).toBeUndefined()
})

test('with several open questions this turn, the snapshot lists this turn\'s in order', async ($, on) => {
  // Q1 is open but from an earlier turn, so the snapshot must not list it.
  const gate = stopWith(on, [open(1, 'turn-0'), open(2), open(3), open(5)])

  expect((await stop($)).block).toBeUndefined()
  expect(gate.open()?.map(row => row.id)).toEqual([2, 3, 5])
})

// FIXTURE: pins the module/hook open-question wire contract. test_stop_gate.py asserts that the
// command hook returns this exact literal for open rows Q2, Q3 and Q5 with the same heads.
const openQuestionReason = 'track: Q2 "question 2" from this turn is still open (2 more open: Q3, Q5). Write the formatted answer once between standalone <!-- A2:start --> and <!-- A2:end --> lines, using its stable numeric id; Track captures it automatically. Do not also send answer_text. For a tool/file-only answer, call mcp__track__mark_answered with the completed answer_text. If it must wait, call mcp__track__mark_answered with status "deferred" and a note. Then finish.'

test('the open-question block built from ANSWER equals the command hook literal', async ($, on) => {
  const gate = stopWith(on, [open(2), open(3), open(5)])
  const built = `track: Q2 "question 2" from this turn is still open (2 more open: Q3, Q5). ${ANSWER.replaceAll('{id}', '2')}. If it must wait, call mcp__track__mark_answered with status "deferred" and a note. Then finish.`

  expect(built).toBe(openQuestionReason)
  expect((await stop($)).block).toBeUndefined()
  expect(gate.open()).toEqual([2, 3, 5].map(id => ({ id, head: `question ${id}` })))
})

// A Stop raised by a Stop hook skips the open-question gate, and its step check publishes the
// snapshot before anything else, so the published open list is the ledger's, not a gated one.
const publishedGate = async ($: Parameters<TestBody>[0], on: On, count: number, gatedTurnId: string | null = null) => {
  store(on, 'ledger', ledgerOf(Array.from({ length: count }, (_, index) => open(index + 1))))
  store(on, 'turn', { currentId: 'turn-1', gatedTurnId })
  store(on, 'activity', { isWorking: true, agentCalls: [], askCalls: [], background: [], tasks: [], owners: {} })
  store(on, 'pending', { inputs: [], nextId: 1 })
  const env = new Map<string, string>()
  on('session.id', () => ({ value: SESSION }))
  on('env.get', (_, e) => ({ value: env.get(e.name) }))
  on('env.set', (_, e) => { env.set(e.name, String(e.value)); return { value: {} } })
  on('classic.Stop', () => ({}))
  await stop($, { stop_hook_active: true })
  const snapshot = JSON.parse(env.get('TRACK_GATE_SNAPSHOT') ?? '{}') as { session_id?: string; open?: unknown[] }
  expect(snapshot.session_id).toBe(SESSION)

  return snapshot
}

test('a snapshot that cuts the open list carries the true open_count', async ($, on) => {
  const snapshot = await publishedGate($, on, OPEN_LISTED + 2)

  expect(snapshot.open).toHaveLength(OPEN_LISTED)
  expect(snapshot).toHaveProperty('open_count', OPEN_LISTED + 2)
})

test('a snapshot that lists every open question has no open_count', async ($, on) => {
  const snapshot = await publishedGate($, on, OPEN_LISTED)

  expect(snapshot.open).toHaveLength(OPEN_LISTED)
  expect(snapshot).not.toHaveProperty('open_count')
})

test('a gated turn publishes no open list and no open_count', async ($, on) => {
  const snapshot = await publishedGate($, on, OPEN_LISTED + 2, 'turn-1')

  expect(snapshot.open).toEqual([])
  expect(snapshot).not.toHaveProperty('open_count')
})

// FIXTURE: pins the plugin/helper wire contract. The independent Python suite
// runs the real helper and checks the same exact messages and exclusive holds
// (test_stop_gate.py::test_v2_messages_match_plugin_and_each_kind_blocks_once).
const freshnessMessages: Array<[FreshnessKind, string]> = [
  ['premature_completion', 'track: task:7 is completed while its owned task worker-7 is still running. Reopen or pause the step, or wait for that task, then finish.'],
  ['stale_in_progress', 'track: task:7 is still in_progress, but no work owns it. Call mark_step with completed, paused, or waiting and the true result, then finish.'],
  ['missing_waiting_request', 'track: "Finish the change" (task:7) is waiting, but the final reply has no 👉 Finish the change: request line. Ask the user visibly, then finish.'],
  ['untracked_edit', 'track: this turn changed files but no step was created or marked. Reuse a step with mark_step or register one with track_steps, then finish.'],
]

for (const [kind, reason] of freshnessMessages) {
  test(`v2 Stop publishes the ${kind} candidate for the command hook and starts no helper`, async ($, on) => {
    const edits = kind === 'untracked_edit'
    const status: Step['status'] = kind === 'premature_completion' ? 'completed' : kind === 'missing_waiting_request' ? 'waiting' : 'in_progress'
    const steps: Step[] = edits ? [] : [{ id: 'task:7', source: 'task', subject: 'Finish the change', status, activeTurnId: 'turn-1' }]
    store(on, 'ledger', { ...ledgerOf([]), steps })
    store<Turn>(on, 'turn', { currentId: 'turn-1', gatedTurnId: null, freshness: {
      turnId: 'turn-1', edits: edits ? ['edit-7', 'edit-8', 'edit-9', 'edit-10'] : [], bash: [], steps: edits ? [] : ['task:7'],
      completed: kind === 'premature_completion' ? [{ id: 'task:7', owner_task_ids: ['worker-7'] }] : [],
      waiting: kind === 'missing_waiting_request' ? ['task:7'] : [],
      response: { turn_id: 'turn-1', request_id: 'fixture-main', arrow_ids: [] }, held: [], nudged: [],
    } })
    store(on, 'activity', { isWorking: true, agentCalls: [], askCalls: [], background: [], tasks: [], owners: {} })
    store(on, 'pending', { inputs: [], nextId: 1 })
    const env = new Map([['CLAUDE_PLUGIN_ROOT', '/fixture/track'], ['CLAUDE_CONFIG_DIR', '/fixture/config']])
    let calls = 0
    on('session.id', () => ({ value: SESSION }))
    on('env.get', (_, e) => ({ value: env.get(e.name) }))
    on('env.set', (_, e) => { env.set(e.name, String(e.value)); return { value: {} } })
    on('classic.Stop', () => ({}))
    // Observed 2026-10-23: own-save publication also calls process.run; model only Stop claims, leaving blob publication unavailable.
    on('process.run', { argv: /^\/.*\/hooks\/stop-gate\.py$/ }, () => {
      calls += 1
      return { value: { exitCode: 0, stdout: JSON.stringify({ decision: 'block', reason }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })

    const payload = { session_id: SESSION, background_tasks: [{ id: 'worker-7', type: 'agent' }] }
    expect((await stop($, payload)).block).toBeUndefined()
    expect(JSON.parse(env.get('TRACK_GATE_SNAPSHOT') ?? '{}')).toMatchObject({ v: 2, session_id: SESSION, turn_id: 'turn-1', open: [], held: [],
      response: { turn_id: 'turn-1', request_id: 'fixture-main' }, candidates: [{ kind }] })
    expect((await stop($, payload)).block).toBeUndefined()
    expect(calls).toBe(0)
  })
}
