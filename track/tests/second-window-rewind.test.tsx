// FIXTURE: a second Claude process on the same session cannot save its Track rows, because the
// first process holds the session's writer lease. Live, session 3c998076, 2026-12-03: the
// resumed window read the first window's newer rows as a rewind, could never save that rewind,
// and dropped every prompt with "Retry after storage is available".
import { expect, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore, trackPrompt } from './kit'
import type { On } from './kit'

const LEASE_HELD = 'another loaded Track instance owns this session'
const old = { id: 1, head: 'Old question', at: 1, turnId: 'old', status: 'open', trackedBy: 'old-call' }
const prepare = (on: On, leaseFailure?: string) => {
  const pool = blobPool(on)
  const initial = { ...EMPTY, nextQuestionId: 2, questions: [old] }
  atomStore(on, 'ledger', initial)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const store = pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: initial } }, 4 * 1024 * 1024, { leaseFailure })
  on('session.id', () => ({ value: SESSION }))
  const proceeded = { count: 0 }
  on('prompt.submit', (_, e) => { proceeded.count++; return { text: e.text, context: e.context } })
  // The first window's tracking call is missing from this window's transcript.
  on('session.messages', () => ({ value: [] }))
  return { store, pool, proceeded, lines: logs(on) }
}

test('a prompt in a second window passes when the other window holds the writer lease', async ($, on) => {
  const { store, pool, proceeded, lines } = prepare(on, LEASE_HELD)
  const first = await trackPrompt($, 'status')
  expect(first.drop).toBeUndefined()
  expect(proceeded.count).toBe(1)
  expect(lines.filter(line => line.includes('open in another Claude window'))).toHaveLength(1)
  const second = await trackPrompt($, 'status again')
  expect(second.drop).toBeUndefined()
  expect(proceeded.count).toBe(2)
  expect(lines.filter(line => line.includes('open in another Claude window'))).toHaveLength(1)
  // The other window's rows stay as it saved them.
  expect((await pool.logical(store, `s:${SESSION}`) as any).ledger.questions).toEqual([old])
})

test('any other refused rewind save still blocks the prompt', async ($, on) => {
  // A rewind of this window's own row (its call was seen here), so the save is attempted.
  atomStore(on, 'seen', { session: SESSION, ids: ['old-call'] })
  const { store, proceeded } = prepare(on)
  store.faults.write = 'rewind store unavailable'
  const refused = await trackPrompt($, 'status')
  expect(proceeded.count).toBe(0)
  expect(refused.drop).toContain('Retry after storage is available')
})
