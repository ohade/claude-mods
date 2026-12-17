// FIXTURE: a ledger that names a Claude Code settings file saves as a v:2 blob while an
// organization-managed security mod is seated. Its two user-tier rules are replayed in memory
// from engine 2.1.334: a process.run whose argv or stdin names a settings file is refused (the
// "saved inline because blob storage is unavailable" toast of 2026-12-16), and an fs.write is
// judged by its path alone. No live security mod.
import { expect, test } from 'claude-code/testing'
import { atomStore, blobPool, logs, pluginStore } from './kit'
import type { Engine, On } from './kit'
import type { Ledger } from '../types'

const ID = 'b10bb10b-0000-4000-8000-000000000001'
const CONFIG = '/fixture/config'
const KEY = `s:${ID}`
const REFUSAL = 'a Claude Code settings file is not for plugins outside policy to write; read settings with $.settings.read'
const INLINE = 'saved inline because blob storage is unavailable'
const SETTINGS_FILE = /settings(\.local)?\.json/i
const CLAUDE_SETTINGS = /\.claude\/(settings|settings\.local|cowork_settings)\.json/i
const CONFIG_SETTINGS = [`${CONFIG}/settings.json`, `${CONFIG}/cowork_settings.json`].map(path => path.toUpperCase())

// The security mod's test, slashes collapsed and case folded: a settings file name, together with a
// settings file under .claude, the CLAUDE_CONFIG_DIR name, or the config directory's own file.
const namesSettingsFile = (text: string): boolean => {
  const folded = text.replace(/[/\\]+/g, '/').toUpperCase()
  return SETTINGS_FILE.test(folded)
    && (CLAUDE_SETTINGS.test(folded) || folded.includes('CLAUDE_CONFIG_DIR') || CONFIG_SETTINGS.some(path => folded.includes(path)))
}

const ledgerNaming = (subject: string): Ledger => ({ v: 1, nextQuestionId: 1, prompts: [], questions: [], session_id: ID,
  steps: [{ id: 'plan:1', source: 'plan', subject, status: 'pending', session_id: ID }] })

const setup = (on: On, ledger: Ledger) => {
  const refused: string[] = []
  on('process.run', (_, e, next) => {
    if (![...e.argv, e.init?.stdin ?? ''].some(namesSettingsFile)) return next(e)
    refused.push(`process.run ${e.argv.join(' ')}`)
    return { deny: REFUSAL }
  })
  on('fs.write', (_, e, next) => {
    if (!namesSettingsFile(e.path)) return next(e)
    refused.push(`fs.write ${e.path}`)
    return { deny: REFUSAL }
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
  ['a ledger that names settings.local.json under CLAUDE_CONFIG_DIR', 'Read $CLAUDE_CONFIG_DIR/settings.local.json'],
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
