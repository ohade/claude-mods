// Second refuter review of the second-window fix (2026-12-03), probes A-D: the other-window notice
// follows every refused lease and never fires in a single window; rows a pending false rewind
// removed come back; a reload never lets a fresh module judge the other window's rows.
import { expect, test } from 'claude-code/testing'
import { describeCheckpoint } from '../hooks/checkpoint'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore, trackPrompt } from './kit'

const HELD = 'another loaded Track instance owns this session'
const NOTICE = 'open in another Claude window'
const timers = globalThis as unknown as { setTimeout: (run: () => void, ms: number) => unknown }
const tick = () => new Promise<void>(resolve => { timers.setTimeout(resolve, 1) })
const heads = async (store: any, pool: any) => ((await pool.logical(store, `s:${SESSION}`) as any).ledger.questions as any[]).map(q => q.head)
const archives = (store: any) => [...store.held.keys()].filter((k: string) => k.startsWith('r:'))

test('one window: a save and a prompt reaching for the lease together raise no other-window notice', async ($, on) => {
  blobPool(on)
  const own = { id: 1, head: 'Own question', at: 1, turnId: 'old', status: 'open', trackedBy: 'own-call' }
  const initial = { ...EMPTY, session_id: SESSION, nextQuestionId: 2, questions: [own] }
  atomStore(on, 'ledger', initial)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let leases = 0
  const options: any = {
    leaseEnding: { count: 0, wait: new Promise<void>(() => {}) },
    // flock: one live holder per session lock file, whatever the module token.
    beforeLockSpawn: (e: any) => { if (e.argv[2] === 'lease') { options.leaseFailure = leases > 0 ? HELD : undefined; leases++ } },
    locks: { grantWait: (mode: string) => mode === 'lease' ? gate : undefined },
  }
  const store = pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: initial } }, 4 * 1024 * 1024, options)
  on('session.id', () => ({ value: SESSION }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'own-call' }, { tool_use_id: 'b-call' }] }] } as never))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  const lines = logs(on)
  const leaseSpawns = () => store.locks.spawns.filter((s: any) => s.argv[2] === 'lease').length
  const save = $.tool.call({ tool: 'mcp__track__track_question', summary: 'Second question', tool_use_id: 'b-call' } as never)
  for (let i = 0; i < 2000 && leaseSpawns() < 1; i++) await tick()
  const prompt = trackPrompt($, 'status')
  for (let i = 0; i < 200; i++) await tick()
  release()
  await save
  expect((await prompt).drop).toBeUndefined()
  expect(lines.filter(l => l.includes(NOTICE))).toHaveLength(0)
  expect(leaseSpawns()).toBe(1)
})

test('a resume refused at session start marks the session, so rows merged after a lease handoff are never judged', async ($, on) => {
  const pool = blobPool(on)
  const other = { id: 1, head: 'Other window row', at: 5, turnId: 'a-turn', status: 'open', trackedBy: 'a-call' }
  const durable = { ...EMPTY, nextQuestionId: 2, questions: [other] }
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  const lease: { leaseFailure?: string } = { leaseFailure: HELD }
  const store = pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: durable } }, 4 * 1024 * 1024, lease)
  on('session.id', () => ({ value: SESSION }))
  let transcript: any[] = []
  on('session.messages', () => ({ value: transcript }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__track__${e.name}` } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.panes', () => ({ deny: 'no panes here' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const lines = logs(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  // The resume really ran into the other window's lease.
  expect(store.locks.spawns.filter((s: any) => s.argv[2] === 'lease').length).toBeGreaterThan(0)
  expect(lines.filter(l => l.includes(NOTICE))).toHaveLength(1)
  expect((await trackPrompt($, 'one')).drop).toBeUndefined()
  // The other window's lease helper ends while that window stays open.
  lease.leaseFailure = undefined
  transcript = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b-call' }] }]
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'This window row', tool_use_id: 'b-call' } as never)
  expect((await trackPrompt($, 'two')).drop).toBeUndefined()
  expect(await heads(store, pool)).toEqual(['Other window row', 'This window row'])
  expect(archives(store)).toEqual([])
})

test('a held lease puts back the rows a pending false rewind removed once the other window exits', async ($, on) => {
  const pool = blobPool(on)
  const generation = '22222222-3333-4444-8555-666666666666'
  const x = { id: 1, head: 'Other window row X', at: 5, turnId: 'a1', status: 'open', trackedBy: 'a-call-x' }
  const own = { id: 2, head: 'Own row', at: 6, turnId: 'b1', status: 'open', trackedBy: 'b-call-own' }
  const y = { id: 3, head: 'Other window row Y', at: 7, turnId: 'a2', status: 'open', trackedBy: 'a-call-y' }
  const atBaseline = { ...EMPTY, session_id: SESSION, nextQuestionId: 3, questions: [x, own] }
  const first = await describeCheckpoint(atBaseline as any, SESSION)
  const later = { ...EMPTY, session_id: SESSION, nextQuestionId: 4, questions: [x, own, y] }
  const second = await describeCheckpoint(later as any, SESSION, first)
  const lease: { leaseFailure?: string } = { leaseFailure: HELD }
  const store = pluginStore(on, {
    [`s:${SESSION}`]: { v: 1, session_id: SESSION, generation, savedAt: 2, ledger: later, checkpoint: second },
    [`h:${SESSION}`]: { v: 1, session_id: SESSION, generation, checkpoint: second },
  }, 4 * 1024 * 1024, lease)
  // A false rewind judged before this code loaded removed X; engine atoms survive the reload.
  atomStore(on, 'ledger', { ...EMPTY, session_id: SESSION, nextQuestionId: 10, questions: [own] })
  atomStore(on, 'durability', { isUnsaved: true, reason: 'held', memorySession: SESSION,
    baseline: { session_id: SESSION, ledger: atBaseline, checkpoint: first, generation },
    rewindSession: SESSION, rewindBaseline: { session_id: SESSION, ledger: atBaseline } } as any)
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  on('session.id', () => ({ value: SESSION }))
  let transcript: any[] = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b-call-own' }] }]
  on('session.messages', () => ({ value: transcript }))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  logs(on)
  expect((await trackPrompt($, 'one')).drop).toBeUndefined()
  lease.leaseFailure = undefined
  transcript = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b-call-own' }, { tool_use_id: 'b-call-new' }] }]
  await $.tool.call({ tool: 'mcp__track__track_question', summary: 'New row here', tool_use_id: 'b-call-new' } as never)
  expect(await heads(store, pool)).toEqual(expect.arrayContaining(['Other window row X', 'Own row', 'Other window row Y', 'New row here']))
})

test('after a plugin reload, a fresh module never judges a row this window did not see', async ($, on) => {
  const pool = blobPool(on)
  const generation = '22222222-3333-4444-8555-666666666666'
  const old = { id: 1, head: 'Old question', at: 1, turnId: 'old', status: 'open', trackedBy: 'old-call', session_id: SESSION }
  const mine = { id: 2, head: 'B row', at: 2, turnId: 'new', status: 'open', trackedBy: 'b-call', session_id: SESSION }
  const saved = { ...EMPTY, session_id: SESSION, nextQuestionId: 3, questions: [old, mine] }
  const checkpoint = await describeCheckpoint(saved as any, SESSION)
  const store = pluginStore(on, {
    [`s:${SESSION}`]: { v: 1, session_id: SESSION, generation, savedAt: 2, ledger: saved, checkpoint },
    [`h:${SESSION}`]: { v: 1, session_id: SESSION, generation, checkpoint },
  }, 4 * 1024 * 1024, {})
  // The end state of the held-lease flow: the other window exited and this one saved; the module
  // was then reloaded, which empties module memory but keeps engine atoms. This window saw only b-call.
  atomStore(on, 'ledger', saved)
  atomStore(on, 'durability', { isUnsaved: false, reason: '', memorySession: SESSION, baseline: { session_id: SESSION, ledger: saved, checkpoint, generation } } as any)
  atomStore(on, 'seen', { [SESSION]: ['b-call'] })
  atomStore(on, 'turn', { currentId: 'new', gatedTurnId: null, eventOrder: 0 })
  on('session.id', () => ({ value: SESSION }))
  on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b-call' }] }] } as never))
  on('prompt.submit', (_, e) => ({ text: e.text, context: e.context }))
  logs(on)
  expect((await trackPrompt($, 'after reload')).drop).toBeUndefined()
  expect(await heads(store, pool)).toEqual(['Old question', 'B row'])
  expect(archives(store)).toEqual([])
})
