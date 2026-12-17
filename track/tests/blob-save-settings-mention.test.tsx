// FIXTURE: a ledger that names a settings file still saves as a v:2 blob when a host policy
// refuses a plugin command whose input names a settings file. The guard below is a stand-in
// for such a policy: it refuses a process.run whose argv or stdin contains one of the fixture's
// settings paths, and judges an fs.write by its path alone.
import { expect, test } from 'claude-code/testing'
import { atomStore, blobPool, logs, pluginStore } from './kit'
import type { Engine, On } from './kit'
import type { Ledger } from '../types'

const ID = 'b10bb10b-0000-4000-8000-000000000001'
const CONFIG = '/fixture/config'
const KEY = `s:${ID}`
const INLINE = 'saved inline because blob storage is unavailable'
const SETTINGS_PATHS = ['~/.claude/settings.json', `${CONFIG}/settings.local.json`]
const namesSettingsFile = (text: string): boolean => SETTINGS_PATHS.some(path => text.includes(path))

const ledgerNaming = (subject: string): Ledger => ({ v: 1, nextQuestionId: 1, prompts: [], questions: [], session_id: ID,
  steps: [{ id: 'plan:1', source: 'plan', subject, status: 'pending', session_id: ID }] })

const setup = (on: On, ledger: Ledger) => {
  const refused: string[] = []
  on('process.run', (_, e, next) => {
    if (![...e.argv, e.init?.stdin ?? ''].some(namesSettingsFile)) return next(e)
    refused.push(`process.run ${e.argv.join(' ')}`)
    return { deny: 'fixture policy: input names a settings file' }
  })
  on('fs.write', (_, e, next) => {
    if (!namesSettingsFile(e.path)) return next(e)
    refused.push(`fs.write ${e.path}`)
    return { deny: 'fixture policy: path is a settings file' }
  })
  atomStore(on, 'ledger', ledger)
  atomStore(on, 'durability', { isUnsaved: false, reason: '', memorySession: ID })
  atomStore(on, 'turn', { currentId: 'save-turn', gatedTurnId: null })
  on('session.id', () => ({ value: ID }))
  const store = pluginStore(on)
  const pool = blobPool(on, { configDir: CONFIG })
  const lines = logs(on)
  return { refused, store, pool, lines }
}
const checkpoint = async ($: Engine) => JSON.parse(String((await $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: ID } as never)).result))

for (const [label, subject] of [
  ['a ledger that names ~/.claude/settings.json', 'Check the hooks in ~/.claude/settings.json'],
  ['a ledger that names the config folder\'s settings.local.json', `Read ${CONFIG}/settings.local.json`],
  ['a ledger that names no settings file', 'Fix the blob save'],
] as const) {
  test(`${label} saves as a v:2 blob with nothing refused and no inline notice`, async ($, on) => {
    const ledger = ledgerNaming(subject)
    const f = setup(on, ledger)
    expect((await checkpoint($)).ok).toBe(true)
    expect(f.refused).toEqual([])
    expect(f.store.held.get(KEY)).toMatchObject({ v: 2 })
    expect((await f.pool.logical(f.store, KEY) as { ledger: unknown }).ledger).toEqual(ledger)
    expect(f.lines.filter(line => line.includes(INLINE))).toEqual([])
  })
}
