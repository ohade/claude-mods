// Third refuter review of the second-window fix (2026-12-03): a window that never sees a refused
// lease still merges the other window's rows; a rewind must not delete them. Probes Q1a and
// Q1-pending, plus the notice wording and a genuine rewind of this window's own row.
import { expect, test } from 'claude-code/testing'
import { checksumOf, describeCheckpoint } from '../hooks/checkpoint'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore, trackPrompt } from './kit'

const NOTICE = 'open in another Claude window'
const timers = globalThis as unknown as { setTimeout: (run: () => void, ms: number) => unknown }
const tick = () => new Promise<void>(resolve => { timers.setTimeout(resolve, 1) })
const heads = async (store: any, pool: any) => ((await pool.logical(store, `s:${SESSION}`) as any).ledger.questions as any[]).map(q => q.head)
const archives = (store: any) => [...store.held.keys()].filter((k: string) => k.startsWith('r:'))
// The other window's save, written to the store as its own module would: next revision, same generation.
const otherSave = async (store: any, pool: any, row: any) => {
  const body = await pool.logical(store, `s:${SESSION}`) as any
  const head = store.held.get(`h:${SESSION}`) as any
  // A distinct display id (the other window numbers from its own counter), so the merge is clean.
  const ledger = { ...body.ledger, nextQuestionId: 51,
    questions: [...body.ledger.questions, { ...row, id: 50, session_id: SESSION }] }
  const checkpoint = await describeCheckpoint(ledger, SESSION, head.checkpoint)
  store.held.set(`s:${SESSION}`, { v: 1, session_id: SESSION, generation: head.generation, savedAt: Date.now(), ledger, checkpoint })
  store.held.set(`h:${SESSION}`, { v: 1, session_id: SESSION, generation: head.generation, checkpoint })
}

// The other window's save of any ledger change, same revision rules as otherSave.
const otherChange = async (store: any, pool: any, change: (l: any) => any) => {
  const body = await pool.logical(store, `s:${SESSION}`) as any
  const head = store.held.get(`h:${SESSION}`) as any
  const ledger = change(body.ledger)
  const checkpoint = await describeCheckpoint(ledger, SESSION, head.checkpoint)
  store.held.set(`s:${SESSION}`, { v: 1, session_id: SESSION, generation: head.generation, savedAt: Date.now(), ledger, checkpoint })
  store.held.set(`h:${SESSION}`, { v: 1, session_id: SESSION, generation: head.generation, checkpoint })
}
// One assistant message per call, so a rewind drops a tail of messages.
const calls = (...ids: string[]) => ids.map(tool_use_id => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id }] }))

test('a window never refused keeps the rows the other window saved while its lease was gone', async ($, on) => {
  const pool = blobPool(on)
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  let endLease!: () => void
  const options: any = { leaseEnding: { count: 0, wait: new Promise<void>(resolve => { endLease = resolve }) } }
  const store = pluginStore(on, {}, 4 * 1024 * 1024, options)
  on('session.id', () => ({ value: SESSION }))
  let transcript: any[] = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'w-call-1' }] }]
  on('session.messages', () => ({ value: transcript }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  const lines = logs(on)
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 1', tool_use_id: 'w-call-1' } as never)
  expect(await heads(store, pool)).toEqual(['W row 1'])
  // W's lease helper ends while W stays open; later leases stay live.
  options.leaseEnding.wait = new Promise<void>(() => {})
  endLease()
  for (let i = 0; i < 50; i++) await tick()
  expect(lines.some(l => l.includes('writer lease ended'))).toBe(true)
  // O takes the free lease, saves its row, and its lease ends (O exits).
  await otherSave(store, pool, { head: 'O row', at: Date.now(), turnId: 'o-turn', status: 'open', trackedBy: 'o-call' })
  transcript = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'w-call-1' }, { tool_use_id: 'w-call-2' }] }]
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 2', tool_use_id: 'w-call-2' } as never)
  const afterSave = await heads(store, pool)
  expect(afterSave).toContain('O row')
  const r = await trackPrompt($, 'status')
  expect(r.drop).toBeUndefined()
  expect(lines.filter(l => l.includes(NOTICE))).toHaveLength(0)
  expect({ final: await heads(store, pool), archives: archives(store) }).toEqual({ final: expect.arrayContaining(['W row 1', 'O row', 'W row 2']), archives: [] })
})

test('after a plugin reload, rows the other window saved are not judged rewound', async ($, on) => {
  const pool = blobPool(on)
  const generation = '22222222-3333-4444-8555-666666666666'
  const w1 = { id: 1, head: 'W row 1', at: 5, turnId: 'w1', status: 'open', trackedBy: 'w-call-1', session_id: SESSION }
  const saved = { ...EMPTY, session_id: SESSION, nextQuestionId: 2, questions: [w1] }
  const first = await describeCheckpoint(saved as any, SESSION)
  const store = pluginStore(on, {
    [`s:${SESSION}`]: { v: 1, session_id: SESSION, generation, savedAt: 2, ledger: saved, checkpoint: first },
    [`h:${SESSION}`]: { v: 1, session_id: SESSION, generation, checkpoint: first },
  }, 4 * 1024 * 1024, { leaseEnding: { count: 0, wait: new Promise<void>(() => {}) } })
  // Engine atoms kept across W's reload: its acknowledged baseline at revision 1, no mark.
  atomStore(on, 'ledger', saved)
  atomStore(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION, baseline: { session_id: SESSION, ledger: saved, checkpoint: first, generation } } as any)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  on('session.id', () => ({ value: SESSION }))
  let transcript: any[] = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'w-call-1' }] }]
  on('session.messages', () => ({ value: transcript }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  const lines = logs(on)
  // While W's lease was gone, O saved its row (revision 2) and then exited.
  await otherSave(store, pool, { head: 'O row', at: Date.now(), turnId: 'o-turn', status: 'open', trackedBy: 'o-call' })
  transcript = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'w-call-1' }, { tool_use_id: 'w-call-2' }] }]
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 2', tool_use_id: 'w-call-2' } as never)
  expect(await heads(store, pool)).toContain('O row')
  expect((await trackPrompt($, 'status')).drop).toBeUndefined()
  expect(lines.filter(l => l.includes(NOTICE))).toHaveLength(0)
  expect({ final: await heads(store, pool), archives: archives(store) }).toEqual({ final: expect.arrayContaining(['W row 1', 'O row', 'W row 2']), archives: [] })
})

test('a pending rewind judged by the old code is dropped, so the other window rows survive its save', async ($, on) => {
  const pool = blobPool(on)
  const generation = '22222222-3333-4444-8555-666666666666'
  const x = { id: 1, head: 'Other window row X', at: 5, turnId: 'a1', status: 'open', trackedBy: 'a-call-x' }
  const own = { id: 2, head: 'Own row', at: 6, turnId: 'b1', status: 'open', trackedBy: 'b-call-own' }
  const y = { id: 3, head: 'Other window row Y', at: 7, turnId: 'a2', status: 'open', trackedBy: 'a-call-y' }
  const atBaseline = { ...EMPTY, session_id: SESSION, nextQuestionId: 3, questions: [x, own] }
  const first = await describeCheckpoint(atBaseline as any, SESSION)
  const later = { ...EMPTY, session_id: SESSION, nextQuestionId: 4, questions: [x, own, y] }
  const second = await describeCheckpoint(later as any, SESSION, first)
  const store = pluginStore(on, {
    [`s:${SESSION}`]: { v: 1, session_id: SESSION, generation, savedAt: 2, ledger: later, checkpoint: second },
    [`h:${SESSION}`]: { v: 1, session_id: SESSION, generation, checkpoint: second },
  }, 4 * 1024 * 1024, {})
  atomStore(on, 'ledger', { ...EMPTY, session_id: SESSION, nextQuestionId: 10, questions: [own] })
  atomStore(on, 'durability', { isUnsaved: true, reason: 'another loaded Track instance owns this session', memorySession: SESSION,
    baseline: { session_id: SESSION, ledger: atBaseline, checkpoint: first, generation },
    rewindSession: SESSION, rewindBaseline: { session_id: SESSION, ledger: atBaseline } } as any)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  on('session.id', () => ({ value: SESSION }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b-call-own' }] }] } as never))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  logs(on)
  expect((await trackPrompt($, 'one')).drop).toBeUndefined()
  expect((await trackPrompt($, 'two')).drop).toBeUndefined()
  expect(await heads(store, pool)).toEqual(expect.arrayContaining(['Other window row X', 'Own row', 'Other window row Y']))
})

test('the notice tells the person to close the other window, since this window saves only after it closes', async ($, on) => {
  const pool = blobPool(on)
  const other = { id: 1, head: 'Other window row', at: 5, turnId: 'a', status: 'open', trackedBy: 'a-call', session_id: SESSION }
  const durable = { ...EMPTY, session_id: SESSION, nextQuestionId: 2, questions: [other] }
  atomStore(on, 'ledger', durable)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const store = pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: durable } }, 4 * 1024 * 1024, { leaseFailure: 'another loaded Track instance owns this session' })
  on('session.id', () => ({ value: SESSION }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b-call' }] }] } as never))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  const lines = logs(on)
  expect((await trackPrompt($, 'one')).drop).toBeUndefined()
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'This window row', tool_use_id: 'b-call' } as never)
  const notices = lines.filter(l => l.includes(NOTICE))
  expect(notices).toHaveLength(1)
  expect(notices[0]).toContain('close the other window')
  expect(notices[0]).not.toContain('keeps the rows from both windows')
  expect(await heads(store, pool)).toEqual(['Other window row'])
})

test('a row this window made is still removed when its turn is rewound before any transcript read', async ($, on) => {
  const pool = blobPool(on)
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const store = pluginStore(on, {}, 4 * 1024 * 1024, { leaseEnding: { count: 0, wait: new Promise<void>(() => {}) } })
  on('session.id', () => ({ value: SESSION }))
  let transcript: any[] = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'w-call-1' }] }]
  on('session.messages', () => ({ value: transcript }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  logs(on)
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'Kept row', tool_use_id: 'w-call-1' } as never)
  transcript = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'w-call-1' }, { tool_use_id: 'w-call-2' }] }]
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'Rewound row', tool_use_id: 'w-call-2' } as never)
  expect(await heads(store, pool)).toEqual(['Kept row', 'Rewound row'])
  // /rewind removes the second call; no prompt read the transcript in between.
  transcript = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'w-call-1' }] }]
  expect((await trackPrompt($, 'after rewind')).drop).toBeUndefined()
  expect(await heads(store, pool)).toEqual(['Kept row'])
})

// Fourth refuter review (2026-12-03, probe R5-P1): answers and step results the other window
// saved carry sources this window never saw, so a rewind of this window's own row keeps them.
test('other-window answers, marker answers and step results survive a rewind of this window own row', async ($, on) => {
  const pool = blobPool(on)
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  let endLease!: () => void
  const options: any = { leaseEnding: { count: 0, wait: new Promise<void>(resolve => { endLease = resolve }) } }
  const store = pluginStore(on, {}, 4 * 1024 * 1024, options)
  on('session.id', () => ({ value: SESSION }))
  let transcript: any[] = calls('w-call-1')
  on('session.messages', () => ({ value: transcript }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  logs(on)
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 1', tool_use_id: 'w-call-1' } as never)
  options.leaseEnding.wait = new Promise<void>(() => {})
  endLease()
  for (let i = 0; i < 50; i++) await tick()
  const now = Date.now()
  const markerText = 'O marker answer'
  const markerHash = await checksumOf(markerText)
  const resultText = 'O verified result'
  const resultHash = await checksumOf(resultText)
  // O answers W row 1 natively, adds a natively answered row and a marker-answered row, and
  // completes a step with a verified result.
  await otherChange(store, pool, l => ({ ...l, nextQuestionId: 60,
    questions: [
      ...l.questions.map((q: any) => q.trackedBy === 'w-call-1' ? { ...q, status: 'answered', answeredAt: now, answeredBy: 'o-ans-w', answerRequestId: 'o-ans-w', answerKey: 'o-ans-w', answerText: 'O answered W' } : q),
      { id: 50, session_id: SESSION, head: 'O answered row', at: now, turnId: 'o1', status: 'answered', trackedBy: 'o-call-50', answeredAt: now, answeredBy: 'o-ans-50', answerRequestId: 'o-ans-50', answerKey: 'o-ans-50', answerText: 'O answer 50' },
      { id: 51, session_id: SESSION, head: 'O marker row', at: now, turnId: 'o2', status: 'answered', trackedBy: 'o-call-51', answeredAt: now, answerRequestId: 'o-msg-aaaa-bbbb-cccc', answerKey: 'o-msg-aaaa-bbbb:A51', answerTextHash: markerHash, answerText: markerText },
    ],
    steps: [...l.steps, { id: 'plan:1', source: 'plan', subject: 'O step', status: 'completed', sourceId: `${SESSION}:plan:1`, resultRequestId: 'o-res', resultAt: now, resultText, resultTextHash: resultHash }],
  }))
  transcript = calls('w-call-1', 'w-call-2')
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 2', tool_use_id: 'w-call-2' } as never)
  expect((await trackPrompt($, 'status')).drop).toBeUndefined()
  // W genuinely rewinds its own W row 2.
  transcript = calls('w-call-1')
  expect((await trackPrompt($, 'after rewind')).drop).toBeUndefined()
  const final = (await pool.logical(store, `s:${SESSION}`) as any).ledger
  expect({
    questions: final.questions.map((q: any) => [q.head, q.status, q.answeredBy ?? q.answerTextHash?.slice(0, 8) ?? null]),
    steps: final.steps.map((s: any) => [s.subject, s.resultRequestId ?? null]),
  }).toEqual({
    questions: [['W row 1', 'answered', 'o-ans-w'], ['O answered row', 'answered', 'o-ans-50'], ['O marker row', 'answered', markerHash.slice(0, 8)]],
    steps: [['O step', 'o-res']],
  })
})
