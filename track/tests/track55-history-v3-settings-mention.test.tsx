import { expect, test } from 'claude-code/testing'
import type { Ledger } from '../types'
import { identifyLedger } from '../hooks/reconcile'
import { historyRoundTripFixture } from './helpers/history-round-trip-fixture'
import { EMPTY } from './kit'

const SESSION = '55555555-0000-4000-8000-000000000001'
const CONFIG = '/fixture/config'
const SETTINGS_PATH = `${CONFIG}/settings.local.json`
const SUBJECT = `Check the options in ${SETTINGS_PATH}`

test('v3 saves and resumes a ledger that mentions a settings file without sending the subject to a process', async ($, on) => {
  const input: Ledger = { ...EMPTY, session_id: SESSION, steps: [
    { id: 'plan:1', source: 'plan', subject: SUBJECT, status: 'pending', session_id: SESSION },
  ] }
  const expected = identifyLedger(input, SESSION)
  const refused: string[] = []
  const processInputs: string[] = []
  on('process.run', (_, event, next) => {
    const inputFields = [...event.argv, event.init?.stdin ?? '', ...Object.entries(event.init?.env ?? {}).flat()]
    processInputs.push(...inputFields)
    if (inputFields.every(value => !value.includes(SETTINGS_PATH))) return next(event)
    refused.push(event.argv[2] ?? event.argv[0] ?? 'process.run')
    return { deny: 'fixture guard refused a settings reference in command input' }
  })

  const fixture = historyRoundTripFixture(on, SESSION, CONFIG, expected)
  const result = await fixture.drive($.tool.call({ tool: 'mcp__track__checkpoint', expected_session: SESSION } as never))
  const receipt: { ok?: boolean; reason?: string } = JSON.parse(String(result.result ?? '{}'))
  expect({ ok: receipt.ok, refused }, 'v3 checkpoint commits with zero guard refusals').toEqual({ ok: true, refused: [] })
  expect(fixture.store.held.has(`s:${SESSION}`), 'checkpoint did not fall back to legacy storage').toBe(false)

  fixture.clearMemory()
  await fixture.drive($.session.start({ cwd: '/fixture/work', surface: 'terminal', isInteractive: true }))
  expect(fixture.ledger.value, 'v3 resume reconstructs the full ledger').toEqual(expected)
  expect(processInputs.filter(value => value.includes(SUBJECT)), 'subprocess input contains no ledger subject').toEqual([])
})
