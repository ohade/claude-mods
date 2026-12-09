// FIXTURE: TRACK-27's approved Stop contract. The Python tests exercise the real
// exclusive claim file; this kit controls only the plugin's helper receipt.
import { expect, mock, test } from 'claude-code/testing'
import type { PluginState, ToolCallResult } from 'claude-code'
import { EMPTY, SESSION, atomStore, logs, pane, pluginStore } from './kit'
import type { Engine, On } from './kit'
import type { Activity, Ledger, Step, Turn } from '../types'

const STALE = 'track: plan:1 is still in_progress, but no work owns it. Call mark_step with completed, paused, or waiting and the true result, then finish.'
const PREMATURE = 'track: plan:1 is completed while its owned task worker-1 is still running. Reopen or pause the step, or wait for that task, then finish.'
const WAITING = 'track: plan:1 is waiting, but the final reply has no 👉 plan:1: request line. Ask the user visibly, then finish.'
const EDIT = 'track: this turn changed files but no step was created or marked. Reuse a step with mark_step or register one with track_steps, then finish.'
const BASH = 'track: this turn ran Bash without a step update; reconcile a step when the command was work.'
const step = (extra: Partial<Step> = {}): Step => ({ id: 'plan:1', source: 'plan', subject: 'Finish the change', status: 'pending', ...extra })
const invoke = ($: Engine, tool: string, input: object = {}) => $.tool.call({ tool, tool_use_id: `${tool}-call`, ...input } as never)
// M11: only a turn with more than 3 edits and no step is an untracked edit, so these fixtures make 4.
const invokeEdits = async ($: Engine, tool = 'Edit', input: object = {}) => {
  for (let n = 1; n <= 4; n++) await invoke($, tool, { tool_use_id: `${tool}-call-${n}`, ...input })
}
const mark = ($: Engine, status: Step['status'], id = 'plan:1') => invoke($, 'mcp__track__mark_step', { id, status })
const response = ($: Engine, text = 'The requested work is ready.', extra: object = {}) => $.session.append({
  door: 'response', uuid: '11111111-2222-4333-8444-555555555555',
  message: { type: 'assistant', role: 'assistant', content: [{ type: 'text', text }] },
  origin: { kind: 'model', model: 'fixture' }, ...extra,
} as never)
const stop = ($: Engine, extra: object = {}) => $.classic.Stop({ session_id: SESSION, stop_hook_active: false, background_tasks: [], ...extra } as never)

const prepare = async ($: Engine, on: On, steps: Step[] = [step()]) => {
  mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', { ...EMPTY, v: 1, steps })
  const turn = atomStore<Turn>(on, 'turn', { currentId: null, gatedTurnId: null, eventOrder: 0 })
  const activity = atomStore<Activity>(on, 'activity', { isWorking: true, agentCalls: [], askCalls: [], background: [], tasks: [], owners: {} })
  atomStore(on, 'pending', { inputs: [], nextId: 1 })
  atomStore(on, 'scroll', { questions: null, steps: null })
  pluginStore(on)
  const lines = logs(on)
  const lower = { block: undefined as string | undefined, payload: {} as { background_tasks?: Array<{ id: string }> } }
  const work = { value: { result: 'fixture success' } as ToolCallResult }
  const claim = { kind: 'stale_in_progress', reason: STALE, taken: false, denied: false, calls: 0 }
  const env = new Map<string, string>([['CLAUDE_PLUGIN_ROOT', '/fixture/track'], ['CLAUDE_CONFIG_DIR', '/fixture/config']])
  const contexts: string[] = []
  on('session.id', () => ({ value: SESSION }))
  on('session.append', (_, e, next) => next(e))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('classic.Stop', (_, e) => { lower.payload = e; return lower.block === undefined ? {} : { block: lower.block } })
  on('prompt.submit', (_, e) => { contexts.push(...(e.context ?? [])); return { text: e.text } })
  on('tool.call', { tool: /^(Edit|Write|MultiEdit|NotebookEdit|Bash)$/ }, () => work.value)
  on('env.get', (_, e) => ({ value: env.get(e.name) }))
  on('env.set', (_, e) => { env.set(e.name, String(e.value)); return { value: {} } })
  // Observed 2026-10-23: own-save publication also calls process.run; model only Stop claims, leaving blob publication unavailable.
  on('process.run', { argv: /^\/.*\/hooks\/stop-gate\.py$/ }, (_, e) => {
    expect(e.argv[1]).toMatch(/^\/.*\/hooks\/stop-gate\.py$/)
    claim.calls++
    if (claim.denied) return { deny: 'fixture claim process denied' }
    const snapshot = JSON.parse(env.get('TRACK_GATE_SNAPSHOT') ?? '{}')
    const candidate = snapshot.candidates?.find((row: { kind: string }) => row.kind === claim.kind)
    const tasks = lower.payload.background_tasks
    const responseKnown = snapshot.response?.turn_id === snapshot.turn_id && typeof snapshot.response?.request_id === 'string'
    const needsOwner = claim.kind === 'stale_in_progress' || claim.kind === 'premature_completion'
    const ownerKnown = Array.isArray(candidate?.owner_task_ids) && Array.isArray(tasks)
    const ownsLive = ownerKnown && candidate.owner_task_ids.some((id: string) => tasks!.some(task => task.id === id))
    const eligible = candidate !== undefined && responseKnown && (!needsOwner || ownerKnown && (claim.kind === 'premature_completion' ? ownsLive : !ownsLive))
    const answer = eligible && !claim.taken ? { decision: 'block', reason: claim.reason } : {}
    if ('decision' in answer) claim.taken = true
    const stderr = !responseKnown ? 'track: main response receipt unavailable' : needsOwner && !ownerKnown ? 'track: owner or background task list unavailable' : ''
    return { value: { exitCode: 0, stdout: JSON.stringify(answer), stderr, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.turn.start({ text: 'Continue the agreed work', turnId: 't1' } as never)
  return { ledger, turn, activity, lines, lower, work, claim, contexts,
    snapshot: () => JSON.parse(env.get('TRACK_GATE_SNAPSHOT') ?? '{}') }
}
// TRACK-46 unit 3 step C: stop-gate.py, the command hook, decides freshness from the published
// snapshot. A case that pinned the module's own block now pins the candidate rows (id, or the kind
// when a row has none) and the response receipt the hook decides on, and that the module returned
// no block and ran no helper; test_step_freshness_stop.py covers each block and its hold.
const published = async ($: Engine, fixture: Awaited<ReturnType<typeof prepare>>, kind: string, extra: object = {}) => {
  expect((await stop($, extra)).block).toBeUndefined()
  expect(fixture.claim.calls).toBe(0)
  const snapshot = fixture.snapshot()
  expect(snapshot.response?.turn_id).toBe(snapshot.turn_id)
  return (snapshot.candidates as Array<{ kind: string; id?: string }>).filter(row => row.kind === kind).map(row => row.id ?? row.kind)
}

test('confirmed clear all refreshes the external Stop snapshot after an established save', async ($, on) => {
  const durable = atomStore<PluginState['track']['durability']>(on, 'durability', { isUnsaved: false, reason: '' })
  const fixture = await prepare($, on)
  await mark($, 'waiting')
  await response($, 'Waiting for the user without a visible request line.')
  expect(durable.value.baseline, 'control: the initial save has established its baseline').toBeDefined()
  const waiting = () => fixture.snapshot().candidates?.some((candidate: { kind: string }) => candidate.kind === 'missing_waiting_request') === true
  expect(waiting(), 'control: command Stop has a candidate for the still-present waiting step').toBe(true)
  const ui = await $.ui.mount(pane('dock'))
  await ui.press({ key: 'clear-steps' })
  expect(fixture.ledger.value.steps).toHaveLength(1)
  expect(waiting(), 'arming is not a clear').toBe(true)
  await ui.press({ key: 'clear-steps' })
  expect(fixture.ledger.value.steps).toEqual([])
  expect(waiting(), 'a cleared step must not remain in the published command-Stop snapshot').toBe(false)
})

test('stale current-turn step without a live owner is published as stale_in_progress and Stop does not block', async ($, on) => {
  const fixture = await prepare($, on)
  await mark($, 'in_progress')
  await response($)
  expect(await published($, fixture, 'stale_in_progress')).toEqual(['plan:1'])
  expect((await stop($)).block).toBeUndefined()
  await mark($, 'completed')
  expect((await stop($)).block).toBeUndefined()
})

for (const exempt of ['prior-turn', 'delegated', 'live-owner', 'cleared'] as const) {
  test(`stale-step gate exempts ${exempt} work`, async ($, on) => {
    const fixture = await prepare($, on, [step({ status: 'in_progress', activeTurnId: exempt === 'prior-turn' ? 'old' : 't1', ...(exempt === 'delegated' && { delegated: true }), ...(exempt === 'cleared' && { cleared: true }) })])
    if (exempt === 'live-owner') fixture.activity.value = { ...fixture.activity.value, owners: { 'worker-1': ['plan:1'] } }
    await response($)
    expect((await stop($, { background_tasks: exempt === 'live-owner' ? [{ id: 'worker-1', type: 'agent' }] : [] })).block).toBeUndefined()
  })
}

test('missing Stop task list or main response nudges and passes', async ($, on) => {
  const fixture = await prepare($, on)
  await mark($, 'in_progress')
  expect((await stop($)).block).toBeUndefined()
  expect(fixture.snapshot().response).toBeUndefined()
  await response($)
  expect((await stop($, { background_tasks: undefined })).block).toBeUndefined()
  expect(fixture.snapshot().candidates).toContainEqual(expect.objectContaining({ kind: 'stale_in_progress', id: 'plan:1' }))
})

test('owned running task prevents premature completion; unrelated task does not', async ($, on) => {
  const fixture = await prepare($, on)
  fixture.claim.kind = 'premature_completion'
  fixture.claim.reason = PREMATURE
  await mark($, 'in_progress')
  fixture.activity.value = { ...fixture.activity.value, owners: { 'worker-1': ['plan:1'], other: ['plan:2'] }, background: ['worker-1', 'other'] }
  await mark($, 'completed')
  expect(fixture.activity.value.owners?.['worker-1']).toBeUndefined()
  await response($)
  expect((await stop($, { background_tasks: [{ id: 'other', type: 'agent' }] })).block).toBeUndefined()
  expect(await published($, fixture, 'premature_completion', { background_tasks: [{ id: 'worker-1', type: 'agent' }] })).toEqual(['plan:1'])
  expect(fixture.snapshot().v).toBe(2)
  expect(fixture.snapshot().candidates).toContainEqual(expect.objectContaining({ kind: 'premature_completion', id: 'plan:1', owner_task_ids: ['worker-1'] }))
})

for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) {
  test(`successful ${tool} without step receipt blocks`, async ($, on) => {
    const fixture = await prepare($, on, [])
    fixture.claim.kind = 'untracked_edit'
    fixture.claim.reason = EDIT
    await invokeEdits($, tool)
    await response($)
    expect(await published($, fixture, 'untracked_edit')).toEqual(['untracked_edit'])
    expect((await stop($)).block).toBeUndefined()
  })
}

for (const outcome of ['denied', 'failed', 'subagent'] as const) {
  test(`${outcome} Edit supplies no main-turn file-write receipt`, async ($, on) => {
    const fixture = await prepare($, on, [])
    fixture.claim.kind = 'untracked_edit'
    fixture.claim.reason = EDIT
    fixture.work.value = outcome === 'denied' ? { deny: 'fixture denial' } : outcome === 'failed' ? { result: 'fixture failure', isError: true } : { result: 'fixture success' }
    await invokeEdits($, 'Edit', outcome === 'subagent' ? { agentId: 'worker' } : {})
    await response($)
    expect(fixture.snapshot().candidates).toEqual([])
    expect((await stop($)).block).toBeUndefined()
  })
}

test('Bash-only and doorbell do not hard-block; Bash nudges once and reminds the next prompt', async ($, on) => {
  const fixture = await prepare($, on, [])
  fixture.claim.kind = 'untracked_edit'
  fixture.claim.reason = EDIT
  await invoke($, 'Bash', { command: 'git status --porcelain' })
  await response($)
  expect((await stop($)).block).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
  expect(fixture.lines.filter(line => line === BASH)).toHaveLength(1)
  await $.prompt.submit({ text: 'Continue the agreed work', origin: { kind: 'composer' } } as never)
  expect(fixture.contexts.join('\n')).toContain(BASH)
  await $.turn.start({ text: ': AMQ doorbell', turnId: 't2' } as never)
  await $.prompt.submit({ text: ': AMQ doorbell run amq drain --include-body then act on it', origin: { kind: 'peer' } } as never)
  await response($)
  expect((await stop($)).block).toBeUndefined()
  expect(fixture.lines.filter(line => line === BASH)).toHaveLength(1)
})

for (const receipt of ['track_steps', 'mark_step', 'TaskCreate', 'TaskUpdate', 'TodoWrite'] as const) {
  test(`successful ${receipt} counts as this turn's step receipt`, async ($, on) => {
    on('tool.call', { tool: 'TaskCreate' }, () => ({ result: { task: { id: '7' } } }))
    on('tool.call', { tool: 'TaskUpdate' }, () => ({ result: { success: true } }))
    on('tool.call', { tool: 'TodoWrite' }, () => ({ result: { newTodos: [{ content: 'Finish', status: 'pending' }] } }))
    const fixture = await prepare($, on, receipt === 'TaskUpdate' ? [step({ taskId: '7' })] : undefined)
    fixture.claim.kind = 'untracked_edit'
    fixture.claim.reason = EDIT
    const inputs = { track_steps: { steps: ['Finish'], replace: true }, mark_step: { id: 'plan:1', status: 'completed' }, TaskCreate: { subject: 'Finish', description: 'Finish' }, TaskUpdate: { taskId: '7', status: 'completed' }, TodoWrite: { todos: [{ content: 'Finish', status: 'pending' }] } }
    await invoke($, receipt.includes('_') ? `mcp__track__${receipt}` : receipt, inputs[receipt])
    await invokeEdits($, 'Edit')
    await response($)
    expect(fixture.snapshot()).toMatchObject({ v: 2, candidates: [] })
    expect((await stop($)).block).toBeUndefined()
  })
}

for (const text of ['A status note.', '👉 plan:2: Please approve.', '```text\n👉 plan:1: Please approve.\n```', '> 👉 plan:1: Please approve.', '👉 plan:1:   ']) {
  test(`waiting step needs its own visible request, excluding ${JSON.stringify(text)}`, async ($, on) => {
    const fixture = await prepare($, on)
    fixture.claim.kind = 'missing_waiting_request'
    fixture.claim.reason = WAITING
    await mark($, 'waiting')
    await response($, text)
    expect(await published($, fixture, 'missing_waiting_request')).toEqual(['plan:1'])
    expect((await stop($)).block).toBeUndefined()
  })
}

test('the full 1200-character main reply can put its waiting arrow after character 1000', async ($, on) => {
  const fixture = await prepare($, on)
  fixture.claim.kind = 'missing_waiting_request'
  fixture.claim.reason = WAITING
  await mark($, 'waiting')
  await response($, `${'x'.repeat(1200)}\n👉 plan:1: Please approve the result.`)
  expect(fixture.turn.value.lastText?.text).not.toContain('👉')
  expect(fixture.snapshot().candidates).toEqual([])
  expect((await stop($)).block).toBeUndefined()
})

test('two waiting steps with one arrow still require the other step request', async ($, on) => {
  const fixture = await prepare($, on, [step(), step({ id: 'plan:2', subject: 'Second check' })])
  fixture.claim.kind = 'missing_waiting_request'
  fixture.claim.reason = WAITING
  await mark($, 'waiting')
  await mark($, 'waiting', 'plan:2')
  await response($, '👉 plan:2: Please approve this check.')
  expect(await published($, fixture, 'missing_waiting_request')).toEqual(['plan:1'])
})

test('a prior-turn waiting step requires no repeated ask', async ($, on) => {
  const fixture = await prepare($, on, [step({ status: 'waiting', activeTurnId: 'old' })])
  fixture.claim.kind = 'missing_waiting_request'
  fixture.claim.reason = WAITING
  await response($)
  expect((await stop($)).block).toBeUndefined()
})

// stop_hook_active no longer bypasses freshness (Ohad, 2026-10-18): track27-recheck.test.tsx.
for (const bypass of [{ agent_id: 'worker' }]) {
  test(`Stop bypass ${JSON.stringify(bypass)} does not consume a freshness hold`, async ($, on) => {
    const fixture = await prepare($, on)
    await mark($, 'in_progress')
    await response($)
    expect((await stop($, bypass)).block).toBeUndefined()
    expect(fixture.claim.calls).toBe(0)
    expect(await published($, fixture, 'stale_in_progress')).toEqual(['plan:1'])
  })
}

test('fallback then plugin shares one hold and respects the lower hook block', async ($, on) => {
  const fixture = await prepare($, on)
  await mark($, 'in_progress')
  await response($)
  fixture.lower.block = STALE
  fixture.claim.taken = true // FIXTURE: the ordinary helper already claimed this kind.
  expect((await stop($)).block).toBe(STALE)
  expect(fixture.claim.calls).toBe(0)
  fixture.lower.block = undefined
  expect((await stop($)).block).toBeUndefined()
})

test('a new turn clears old work receipts and held kinds', async ($, on) => {
  const fixture = await prepare($, on, [])
  fixture.claim.kind = 'untracked_edit'
  fixture.claim.reason = EDIT
  await invokeEdits($, 'Edit')
  await response($)
  expect(await published($, fixture, 'untracked_edit')).toEqual(['untracked_edit'])
  await $.turn.start({ text: 'Continue', turnId: 't2' } as never)
  fixture.claim.taken = false
  await response($)
  expect((await stop($)).block).toBeUndefined()
  await invokeEdits($, 'Edit')
  await response($)
  expect(await published($, fixture, 'untracked_edit')).toEqual(['untracked_edit'])
})
