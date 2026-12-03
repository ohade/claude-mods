// FIXTURE: a window that found another Claude process holding its session's writer lease never
// judges a rewind for that session again. Its transcript lacks the other process's tracking
// calls, so a judged rewind would delete that process's rows once the lease frees.
// Refuter review of 9d6342c, 2026-12-03 (probe F: durable ["Old question"] became ["B row"]).
import { expect, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore, trackPrompt } from './kit'
import type { On } from './kit'

const old = { id: 1, head: 'Old question', at: 1, turnId: 'old', status: 'open', trackedBy: 'old-call' }
const prepare = (on: On, leaseFailure: string | undefined) => {
  const pool = blobPool(on)
  const initial = { ...EMPTY, nextQuestionId: 2, questions: [old] }
  atomStore(on, 'ledger', initial)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const lease: { leaseFailure?: string } = { leaseFailure }
  const store = pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: initial } }, 4 * 1024 * 1024, lease)
  let identity: () => { value: string } = () => ({ value: SESSION })
  on('session.id', () => identity())
  const proceeded = { count: 0 }
  on('prompt.submit', (_, e) => { proceeded.count++; return { text: e.text, context: e.context } })
  // The other window's tracking call is missing from this window's transcript.
  on('session.messages', () => ({ value: [] }))
  return { store, pool, lease, proceeded, lines: logs(on), failIdentity: () => { identity = () => { throw new Error('session id unavailable') } } }
}
const heads = async (store: any, pool: any) => ((await pool.logical(store, `s:${SESSION}`) as any).ledger.questions as any[]).map(q => q.head)

test('the other window keeps its rows after it exits and this window saves', async ($, on) => {
  const { store, pool, lease, proceeded, lines } = prepare(on, 'another loaded Track instance owns this session')
  expect((await trackPrompt($, 'status')).drop).toBeUndefined()
  const untouched = JSON.stringify([...store.held.entries()])
  // The other window exits: its lease is free.
  lease.leaseFailure = undefined
  expect((await trackPrompt($, 'status again')).drop).toBeUndefined()
  expect(proceeded.count).toBe(2)
  expect(JSON.stringify([...store.held.entries()])).toBe(untouched)
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'B row', tool_use_id: 'b-call' } as never)
  expect(await heads(store, pool)).toEqual(['Old question', 'B row'])
  const notice = lines.filter(line => line.includes('open in another Claude window'))
  expect(notice).toHaveLength(1)
  // Second refuter: the old 'saves nothing from this window' text stopped being true once the other window exits.
  expect(notice[0]).toContain('Close one of the windows')
})

test('a lease refused for another reason still blocks the prompt', async ($, on) => {
  const { proceeded } = prepare(on, 'session writer identity is unknown')
  const refused = await trackPrompt($, 'status')
  expect(proceeded.count).toBe(0)
  expect(refused.drop).toContain('Retry after storage is available')
})

test('an unreadable session identity after a held lease still blocks the prompt', async ($, on) => {
  const { proceeded, failIdentity } = prepare(on, 'another loaded Track instance owns this session')
  expect((await trackPrompt($, 'status')).drop).toBeUndefined()
  failIdentity()
  const refused = await trackPrompt($, 'status again')
  expect(proceeded.count).toBe(1)
  expect(refused.drop).toContain('rewind')
})
