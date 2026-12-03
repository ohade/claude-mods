// Fourth refuter review of the second-window fix (2026-12-03). What this window saw is kept per
// session, so a session switch never hides a rewind of this window's own row (probes R5-P2b and
// R5-P5). A lease another window holds is remembered for 30 s, so prompts in this window skip the
// 3 s lock wait while that window is open.
import { expect, mock, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore, trackPrompt } from './kit'

const OTHER = '33333333-4444-4555-8666-777777777777'
const HELD = 'another loaded Track instance owns this session'
const heads = async (store: any, pool: any, id = SESSION) => (((await pool.logical(store, `s:${id}`) as any)?.ledger?.questions ?? []) as any[]).map(q => q.head)
// One assistant message per call, so a rewind drops a tail of messages.
const calls = (...ids: string[]) => ids.map(tool_use_id => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id }] }))
const driver = (on: any) => {
  const clock = mock.clock(on)
  const drive = async <T,>(call: Promise<T>): Promise<T> => {
    let finished = false
    void call.then(() => { finished = true }, () => { finished = true })
    await clock.settle()
    for (let i = 0; i < 20 && !finished; i++) { await clock.advance(1000); await clock.settle() }
    return call
  }
  return { clock, drive }
}
const twoSessions = (on: any) => {
  const pool = blobPool(on)
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const store = pluginStore(on, {}, 4 * 1024 * 1024, {})
  const at = { sid: SESSION }
  on('session.id', () => ({ value: at.sid }))
  const transcripts: Record<string, any[]> = { [SESSION]: calls('w-call-1'), [OTHER]: calls('t-call-1') }
  on('session.messages', () => ({ value: transcripts[at.sid] }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text, context: e.context }))
  logs(on)
  return { pool, store, at, transcripts }
}

test('a rewind of this window own row right after switching back is still judged', async ($, on) => {
  const { drive } = driver(on)
  const { pool, store, at, transcripts } = twoSessions(on)
  await drive($.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 1', tool_use_id: 'w-call-1' } as never))
  transcripts[SESSION] = calls('w-call-1', 'w-call-2')
  await drive($.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 2', tool_use_id: 'w-call-2' } as never))
  at.sid = OTHER
  await drive($.tool.call({ tool: 'mcp__track__track_question', summary: 'T row', tool_use_id: 't-call-1' } as never))
  at.sid = SESSION
  // /rewind in this session removes W row 2's call; the next owned event loads this session again.
  transcripts[SESSION] = calls('w-call-1')
  await drive($.tool.call({ tool: 'mcp__track__lookup_rows', tool_use_id: 'w-lookup' } as never))
  expect((await drive(trackPrompt($, 'after rewind 1'))).drop).toBeUndefined()
  expect((await drive(trackPrompt($, 'after rewind 2'))).drop).toBeUndefined()
  expect({ here: await heads(store, pool), other: await heads(store, pool, OTHER) }).toEqual({ here: ['W row 1'], other: ['T row'] })
})

test('a proven rewind whose save failed before a session switch is judged again on return', async ($, on) => {
  const { drive } = driver(on)
  const { pool, store, at, transcripts } = twoSessions(on)
  await drive($.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 1', tool_use_id: 'w-call-1' } as never))
  transcripts[SESSION] = calls('w-call-1', 'w-call-2')
  await drive($.tool.call({ tool: 'mcp__track__track_question', summary: 'W row 2', tool_use_id: 'w-call-2' } as never))
  transcripts[SESSION] = calls('w-call-1')
  store.faults.write = 'store down'
  await drive(trackPrompt($, 'rewind refused'))
  store.faults.write = ''
  at.sid = OTHER
  await drive($.tool.call({ tool: 'mcp__track__track_question', summary: 'T row', tool_use_id: 't-call-1' } as never))
  at.sid = SESSION
  await drive($.tool.call({ tool: 'mcp__track__lookup_rows', tool_use_id: 'w-lookup' } as never))
  expect((await drive(trackPrompt($, 'back 1'))).drop).toBeUndefined()
  expect((await drive(trackPrompt($, 'back 2'))).drop).toBeUndefined()
  expect({ here: await heads(store, pool), other: await heads(store, pool, OTHER) }).toEqual({ here: ['W row 1'], other: ['T row'] })
})

test('a lease held by another window is remembered for 30 s, so prompts skip the lock wait', async ($, on) => {
  const { clock, drive } = driver(on)
  const pool = blobPool(on)
  const old = { id: 1, head: 'Old question', at: 1, turnId: 'old', status: 'open', trackedBy: 'old-call' }
  const initial = { ...EMPTY, nextQuestionId: 2, questions: [old] }
  atomStore(on, 'ledger', initial)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const leases: string[] = []
  pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: initial } }, 4 * 1024 * 1024, {
    leaseFailure: HELD,
    beforeLockSpawn: request => { if (request.argv[2] === 'lease') leases.push(request.argv[3]!) },
  })
  on('session.id', () => ({ value: SESSION }))
  on('session.messages', () => ({ value: [] }))
  const proceeded = { count: 0 }
  on('prompt.submit', (_, e) => { proceeded.count++; return { text: e.text, context: e.context } })
  logs(on)
  expect((await drive(trackPrompt($, 'first'))).drop).toBeUndefined()
  const afterFirst = leases.length
  expect(afterFirst).toBeGreaterThan(0)
  await clock.advance(5000)
  expect((await drive(trackPrompt($, 'second'))).drop).toBeUndefined()
  expect(leases.length).toBe(afterFirst)
  // After 30 s the window asks again, so it saves once the other window has closed.
  await clock.advance(30000)
  expect((await drive(trackPrompt($, 'third'))).drop).toBeUndefined()
  expect(leases.length).toBeGreaterThan(afterFirst)
  expect(proceeded.count).toBe(3)
})
