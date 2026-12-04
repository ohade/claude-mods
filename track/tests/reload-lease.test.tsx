// FIXTURE: after a hot reload, the old module's lease helper can outlive the reload for a while
// (observed 2026-12-03 after deploying 849e82e: refused for minutes, then the false notice "this
// session is also open in another Claude window"). writer-lock.py now names that refusal: the
// holder runs under the same Claude process. This window's own earlier instance is no other window.
import { expect, mock, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore, trackPrompt } from './kit'
import type { On } from './kit'

const RELOAD_HELD = 'an earlier Track instance in this Claude process still holds this session'
const NOTICE = 'open in another Claude window'
const own = { id: 1, head: 'Own question', at: 1, turnId: 'old', status: 'open', trackedBy: 'own-call' }

const prepare = (on: On) => {
  const pool = blobPool(on)
  const initial = { ...EMPTY, nextQuestionId: 2, questions: [own] }
  atomStore(on, 'ledger', initial)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const lease: { leaseFailure?: string } = { leaseFailure: RELOAD_HELD }
  const store = pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: initial } }, 4 * 1024 * 1024, lease)
  on('session.id', () => ({ value: SESSION }))
  const proceeded = { count: 0 }
  on('prompt.submit', (_, e) => { proceeded.count++; return { text: e.text, context: e.context } })
  const leaseSpawns = () => store.locks.spawns.filter(spawn => spawn.argv[2] === 'lease').length
  return { store, pool, lease, proceeded, leaseSpawns, lines: logs(on) }
}
const heads = async (store: any, pool: any) => ((await pool.logical(store, `s:${SESSION}`) as any).ledger.questions as any[]).map(q => q.head)

test('a rewind save refused by this process\'s earlier Track instance passes the prompt with no other-window notice', async ($, on) => {
  // This window's own row is missing from its transcript, so the prompt judges it rewound and saves.
  atomStore(on, 'seen', { [SESSION]: ['own-call'] })
  on('session.messages', () => ({ value: [] }))
  const { proceeded, lines } = prepare(on)
  const prompt = await trackPrompt($, 'status')
  expect(prompt.drop).toBeUndefined()
  expect(proceeded.count).toBe(1)
  expect(lines.filter(line => line.includes(NOTICE))).toEqual([])
  expect(lines.some(line => line.includes('earlier Track instance'))).toBe(true)
})

test('after a refusal by the earlier instance, saves wait 5 s, then take the lease once it is free', async ($, on) => {
  const clock = mock.clock(on)
  on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'own-call' }] }] } as never))
  const { store, pool, lease, leaseSpawns, lines } = prepare(on)
  const ask = (summary: string, id: string) => $.tool.call({ tool: 'mcp__track__track_question', summary, tool_use_id: id } as never)
  await ask('A row', 'a-call')
  expect(leaseSpawns()).toBe(1)
  // The earlier instance exits.
  lease.leaseFailure = undefined
  await clock.advance(2000)
  await ask('B row', 'b-call')
  expect(leaseSpawns()).toBe(1)
  await clock.advance(4000)
  await ask('C row', 'c-call')
  expect(leaseSpawns()).toBe(2)
  expect(await heads(store, pool)).toEqual(['Own question', 'A row', 'B row', 'C row'])
  expect(lines.filter(line => line.includes(NOTICE))).toEqual([])
})

test('a save inside the 5 s after a refusal by the earlier instance names that instance, and the lease is retried at 5 s', async ($, on) => {
  const clock = mock.clock(on)
  on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'own-call' }] }] } as never))
  const { lease, leaseSpawns, lines } = prepare(on)
  const ask = (summary: string, id: string) => $.tool.call({ tool: 'mcp__track__track_question', summary, tool_use_id: id } as never)
  await ask('A row', 'a-call')
  expect(leaseSpawns()).toBe(1)
  lease.leaseFailure = undefined
  await clock.advance(4999)
  const before = lines.length
  await ask('B row', 'b-call')
  expect(leaseSpawns()).toBe(1)
  const replayed = lines.slice(before)
  expect(replayed.some(line => line.includes(RELOAD_HELD))).toBe(true)
  expect(replayed.some(line => line.includes('another loaded Track instance'))).toBe(false)
  expect(lines.filter(line => line.includes(NOTICE))).toEqual([])
  await clock.advance(1)
  await ask('C row', 'c-call')
  expect(leaseSpawns()).toBe(2)
})
