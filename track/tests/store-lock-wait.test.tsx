// FIXTURE: the helper grants a write only after other sessions' saves release store.lock.
// The client must wait as long as the helper does, not time out at 4 s and leave the ledger unsaved.
import { expect, mock, test } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, pluginStore } from './kit'

const timers = globalThis as unknown as { setTimeout: (run: () => void, ms: number) => unknown }
const eventually = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise<void>(resolve => { timers.setTimeout(resolve, 10) })
  return check()
}

test('a write grant that arrives after 5 s of store contention still saves', async ($, on) => {
  const clock = mock.clock(on)
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: 't1', gatedTurnId: null })
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/config' })
  let release!: () => void
  const contention = new Promise<void>(go => { release = go })
  let waiting = false
  pluginStore(on, {}, undefined, { locks: { grantWait: mode => {
    if (mode !== 'write') return undefined
    waiting = true
    return contention
  } } })
  on('session.id', () => ({ value: SESSION }))
  const call = $.tool.call({ tool: 'mcp__track__checkpoint', expected_session: SESSION } as never)
  expect(await eventually(() => waiting)).toBe(true)
  await clock.advance(5_000)
  release()
  const result = await call
  expect(JSON.stringify(result)).not.toContain('timed out')
  expect(JSON.parse(String(result.result)).ok).toBe(true)
})
