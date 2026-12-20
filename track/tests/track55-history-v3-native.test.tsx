import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { historyRoundTripFixture } from './helpers/history-round-trip-fixture'
import { EMPTY } from './kit'
import type { On } from './kit'

const CONFIG = '/fixture/config'
const SESSION = '55555555-0000-4000-8000-000000000002'
type Options = NonNullable<Parameters<typeof historyRoundTripFixture>[4]>
type Checkpoint = { ok: boolean; reason?: string }

function fixture(on: On, options?: Options) {
  return historyRoundTripFixture(on, SESSION, CONFIG, { ...EMPTY, session_id: SESSION, steps: [
    { id: 'plan:1', source: 'plan', subject: 'saved step', status: 'pending', session_id: SESSION },
  ] }, options)
}

async function checkpoint($: Engine): Promise<Checkpoint> {
  const response = await $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: SESSION } as never)
  return JSON.parse(String(response.result))
}

async function refuseRead($: Engine, on: On, options: Options, reason: string) {
  let damaged = false
  const f = fixture(on, {
    transport: { readReference: reference => damaged ? options.transport?.readReference?.(reference) ?? reference : reference },
    readText: text => damaged ? options.readText?.(text) ?? text : text,
  })
  expect(await f.drive(checkpoint($)), 'seed the durable ledger through a normal save').toMatchObject({ ok: true })
  damaged = true
  f.clearMemory()
  await f.drive($.session.start({ cwd: '/fixture/work', surface: 'terminal', isInteractive: true }))
  expect(f.durability.value.reason, 'resume reports the body refusal').toContain(reason)
  expect(f.ledger.value.steps, 'a refused body supplies no live rows').toEqual([])
}

test('history read refuses an object with a different checksum', async ($, on) => {
  await refuseRead($, on, {
    transport: { readReference: reference => ({ ...reference, checksum: '0'.repeat(64) }) },
  }, 'checksum or size differs')
})

test('history read refuses an object with a different size', async ($, on) => {
  await refuseRead($, on, {
    transport: { readReference: reference => ({ ...reference, bytes: reference.bytes - 1 }) },
  }, 'checksum or size differs')
})

test('history read refuses duplicate JSON keys', async ($, on) => {
  await refuseRead($, on, {
    readText: text => '{"nextQuestion\\u0049d":0,' + text.slice(1),
  }, 'duplicate JSON key')
})

test('history read refuses a ledger larger than one MiB', async ($, on) => {
  await refuseRead($, on, {
    readText: text => '{"oversize":"' + 'a'.repeat(1024 * 1024) + '",' + text.slice(1),
  }, 'invalid native history grant')
})

test('history bind refuses a candidate with a different nonce', async ($, on) => {
  const f = fixture(on, { transport: { bindCandidates: store => ({ [store]: 'c'.repeat(64) }) } })
  const result = await f.drive(checkpoint($))
  expect(result, 'bind requires the requested nonce').toMatchObject({ ok: false, reason: expect.stringContaining('store identity unproven') })
})

test('history bind refuses when two stores match the nonce', async ($, on) => {
  const f = fixture(on, {
    transport: { bindCandidates: (store, nonce) => ({ [store]: nonce, [store.replace('plugins', 'cowork_plugins')]: nonce }) },
  })
  const result = await f.drive(checkpoint($))
  expect(result, 'bind requires exactly one match').toMatchObject({ ok: false, reason: expect.stringContaining('store identity ambiguous') })
})

test('history leaves a nonzero completion pending even with a valid final reply', async ($, on) => {
  const f = fixture(on, { transport: { completionExitCode: op => op === 'save' ? 1 : 0 } })
  const result = await f.drive(checkpoint($))
  expect(result, 'completion exit status must be checked').toMatchObject({
    ok: false, reason: expect.stringContaining('save outcome pending: history save did not answer: native history completion did not answer'),
  })
  expect(f.pending.value, 'request remains available to resolve').not.toBeNull()
})

test('history marks a silent child pending at the eight-second deadline', async ($, on) => {
  let signalStarted!: () => void
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  const f = fixture(on, { transport: { onSilentSave: signalStarted } })
  const pending = checkpoint($)
  let outcome: Checkpoint | undefined
  void pending.then(result => { outcome = result }, () => undefined)
  await started
  await f.clock.advance(7999)
  expect(outcome, 'save remains unsettled before the deadline').toBeUndefined()
  await f.clock.advance(2)
  expect(outcome, 'silent save is pending after the deadline').toMatchObject({
    ok: false, reason: expect.stringContaining('save outcome pending: history save did not answer: history receipt timed out'),
  })
  expect(f.pending.value, 'request remains available to resolve').not.toBeNull()
})
