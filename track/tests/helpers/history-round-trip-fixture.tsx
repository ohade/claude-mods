import { mock } from 'claude-code/testing'
import type { ProcessRunResult } from 'claude-code'
import type { Ledger } from '../../types'
import { EMPTY, atomStore, blobPool, logs, pluginStore, seenOf, settleUntil } from '../kit'
import type { On } from '../kit'
import { historyTestTransport } from './history-test-transport'

const STORE = 'plugins--track_inline-a0b48c8b9db0'

const reply = (record: Record<string, unknown>, exitCode = 0): ProcessRunResult => ({
  exitCode, stdout: `${JSON.stringify(record)}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
})

// The fixture models the history helper and engine store. The plugin still
// chooses its route, writes its checkpoint, and decodes the body on resume.
type RoundTripOptions = {
  transport?: Parameters<typeof historyTestTransport>[3]
  readText?: (text: string) => string
}

export function historyRoundTripFixture(on: On, session: string, config: string, initial: Ledger, options: RoundTripOptions = {}) {
  const clock = mock.clock(on)
  const ledger = atomStore<Ledger>(on, 'ledger', structuredClone(initial))
  atomStore(on, 'seen', seenOf(initial, session))
  const durability = atomStore(on, 'durability', { isUnsaved: false, reason: '', memorySession: session })
  atomStore(on, 'turn', { currentId: 'fixture-turn', gatedTurnId: null, eventOrder: 0 })
  atomStore(on, 'pane', { isOpen: false, hidden: false, closedByPerson: false, autoOpenDone: true })
  const pending = atomStore(on, 'historyPending', null)
  const store = pluginStore(on)
  blobPool(on, { configDir: config })
  logs(on)
  on('env.get', { name: /^TRACK_HISTORY_V3$/ }, () => ({ value: '1' }))
  on('session.id', () => ({ value: session }))
  on('session.messages', () => ({ value: [] }))
  on('session.start', (_, event) => ({ cwd: event.cwd }))
  on('tool.register', (_, event) => ({ value: { tool: `mcp__track__${event.name}` } }))
  on('command.register', (_, event) => ({ value: { command: event.name } }))

  let saved: { root: { seq: number; generation: unknown; checkpoint: unknown }; text: string; hash: string } | undefined
  historyTestTransport(on, config, async ({ argv, request }) => {
    const op = argv[2]
    const envelope = { ok: true, protocol: 3, op }
    if (op === 'bind') return reply({ ...envelope, store: STORE })
    if (op === 'collect') return reply(envelope)
    if (op === 'read') return reply(saved === undefined ? { ...envelope, state: 'absent' } : {
      ...envelope, state: 'valid', root: saved.root, root_sha256: saved.hash, ledger_text: options.readText?.(saved.text) ?? saved.text,
    })
    if (op !== 'save' || typeof request.ledger_text !== 'string') {
      return reply({ ...envelope, ok: false, phase: 'precommit', request_id: request.request_id, reason: 'fixture request unsupported' }, 1)
    }
    const root = { seq: (saved?.root.seq ?? 0) + 1, generation: request.generation, checkpoint: request.checkpoint }
    const rootBytes = new TextEncoder().encode(JSON.stringify(root))
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', rootBytes)), byte => byte.toString(16).padStart(2, '0')).join('')
    saved = { root, text: request.ledger_text, hash }
    return reply({ ...envelope, request_id: request.request_id, seq: root.seq, root_sha256: hash })
  }, options.transport)

  async function drive<T>(call: Promise<T>): Promise<T> {
    let finished = false
    void call.then(() => { finished = true }, () => { finished = true })
    await settleUntil(clock, () => finished)
    if (!finished) await clock.advance(10_000)
    return call
  }
  return {
    clock, drive, store, ledger, durability, pending,
    clearMemory: () => { ledger.value = structuredClone(EMPTY) },
  }
}
