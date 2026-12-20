// OS FIXTURE: production Track history against real Python in a temporary config.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { plugin } from 'bun'
import type { HistorySave } from '../../hooks/history-native'
import type { HistoryOp, HistoryRun } from '../../hooks/history-receipts'

type ProcessSpawnRequest = { argv: readonly string[]; input?: string; env?: Record<string, string> }
type ProcessSpawnChunk = { stream: 'stdout' | 'stderr'; text: string }
type ProcessSpawnResult = { code: number | null; signal: NodeJS.Signals | null }
type ExpectedRoot = { absent: true } | { seq: number; root_sha256: string }

// runHistory uses the engine boundary below. Its module declares atoms at load time.
plugin({
  name: 'track-history-fixture-atoms',
  setup(build) {
    build.module('claude-code', () => ({
      exports: { atom: () => undefined, read: () => { throw new Error('unexpected state read') },
        update: () => { throw new Error('unexpected state update') } },
      loader: 'object',
    }))
  },
})
const root = resolve(import.meta.dir, '../..')
const { runHistory }: {
  runHistory(engine: unknown, op: HistoryOp, request: Record<string, unknown>, save?: HistorySave): Promise<HistoryRun>
} = await import(join(root, 'hooks/ledger-store.ts'))
const { historyObject } = await import('../../hooks/history-native')

type Child = { stop: () => Promise<void> }
const modes = ['non-object', 'before-write', 'roundtrip', 'during-write'] as const
type Mode = typeof modes[number]
const requested = process.argv[2] ?? 'all'

function launch(config: string, children: Child[], { argv, input, env }: ProcessSpawnRequest) {
  const inherited = { ...process.env, CLAUDE_CONFIG_DIR: config, TRACK_LOCK_DIR: undefined, TRACK_LOCK_PROTOCOL: undefined }
  const child = spawn(argv[0]!, argv.slice(1), { env: { ...inherited, ...env }, cwd: config, stdio: ['pipe', 'pipe', 'pipe'] })
  type Item = IteratorResult<ProcessSpawnChunk, ProcessSpawnResult>
  const output: Item[] = []
  let resume: ((item: Item) => void) | undefined
  const push = (item: Item) => {
    if (resume === undefined) output.push(item)
    else {
      const deliver = resume
      resume = undefined
      deliver(item)
    }
  }
  child.stdout.setEncoding('utf8').on('data', text => push({ done: false, value: { stream: 'stdout', text } }))
  child.stderr.setEncoding('utf8').on('data', text => push({ done: false, value: { stream: 'stderr', text } }))
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
  })
  const result = new Promise<ProcessSpawnResult>((done, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      const value = { code, signal }
      push({ done: true, value })
      done(value)
    })
  })
  void result.catch(() => undefined)
  child.stdin.end(input)
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    const fallback = setTimeout(() => child.kill('SIGKILL'), 1000)
    try { await result } finally { clearTimeout(fallback) }
  }
  children.push({ stop })
  const stream = {
    next: () => output.length > 0 ? Promise.resolve(output.shift()!) : new Promise<Item>(resolve => { resume = resolve }),
    return: async (value: ProcessSpawnResult): Promise<Item> => { await stop(); return { done: true, value } },
    result,
  }
  return stream
}

function pause() {
  let ready!: () => void
  let resume!: () => void
  const reached = new Promise<void>(resolve => { ready = resolve })
  const released = new Promise<void>(resolve => { resume = resolve })
  return { reached, resume, wait: () => { ready(); return released } }
}

function createEngine(config: string, children: Child[]) {
  const spawnProcess = (request: ProcessSpawnRequest) => launch(config, children, request)
  const io: { pauseRead?: () => Promise<void>; pauseWrite?: () => Promise<void>; expire?: () => void } = {}
  const operations: string[] = []
  const engine = {
    plugin: { root },
    env: { get: async (name: string) => name === 'CLAUDE_CONFIG_DIR' ? config : undefined },
    clock: { after: (ms: number, callback: () => void) => {
      io.expire = callback
      const timer = setTimeout(callback, ms)
      return { cancel: () => clearTimeout(timer) }
    } },
    fs: {
      stat: async () => { throw new Error('fixture config has no state alias') },
      read: async (path: string, { length, offset }: { length: number; offset: number }) => {
        if (io.pauseRead !== undefined && path.includes('/objects/')) await io.pauseRead()
        const fd = openSync(path, 'r')
        try {
          const bytes = Buffer.alloc(length)
          const nread = readSync(fd, bytes, 0, length, offset)
          return { base64: bytes.subarray(0, nread).toString('base64') }
        } finally { closeSync(fd) }
      },
      write: async (path: string, text: string) => {
        operations.push('write')
        if (io.pauseWrite !== undefined) await io.pauseWrite()
        writeFileSync(path, text, { mode: 0o600 })
      },
      rename: async (from: string, to: string) => { operations.push('rename'); renameSync(from, to) },
      remove: async (path: string) => unlinkSync(path),
    },
    process: {
      spawn: spawnProcess,
      run: async (argv: string[], init: { stdin: string; env: Record<string, string>; timeoutMs: number }) => {
        const stream = spawnProcess({ argv, input: init.stdin, env: init.env })
        const timer = setTimeout(() => void stream.return({ code: null, signal: 'SIGTERM' }).catch(() => undefined), init.timeoutMs)
        let stdout = '', stderr = ''
        try {
          for (;;) {
            const next = await stream.next()
            if (next.done) return { exitCode: next.value.code, stdout, stderr }
            if (next.value.stream === 'stdout') stdout += next.value.text
            else stderr += next.value.text
          }
        } finally { clearTimeout(timer) }
      },
    },
  }
  return { engine, operations, io }
}

async function checkMode(mode: Mode, config: string, children: Child[]) {
  const { engine, operations, io } = createEngine(config, children)
  const nonce = 'a'.repeat(64)
  const directory = join(config, 'plugins', 'store')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, 'track_inline-a0b48c8b9db0.json'),
    JSON.stringify({ 'v3:bind': { v: 1, nonce }, 's:legacy': { note: 'Check ~/.claude/settings.json' } }), { mode: 0o600 })
  const bind = await runHistory(engine, 'bind', { v: 3, op: 'bind', plugin: 'track', nonce })
  assert.equal(bind.kind, 'ok', 'real bind receipt')
  const store = 'plugins--track_inline-a0b48c8b9db0'
  assert.equal(bind.response.store, store, 'real bind names the matching file')
  const session = randomUUID()
  const token = randomUUID()
  const generation = randomUUID()
  const scope = { v: 3, store, session_id: session }
  const read = () => runHistory(engine, 'read', { ...scope, op: 'read' })
  const absent = await read()
  assert.equal(absent.kind, 'ok', 'real absent read receipt')
  assert.equal(absent.response.state, 'absent')

  const lease = engine.process.spawn({
    argv: ['python3', join(root, 'hooks/writer-lock.py'), 'lease', session, token],
    env: { TRACK_LOCK_PROTOCOL: '2' },
  })
  const leaseReceipt = await lease.next()
  assert(!leaseReceipt.done && leaseReceipt.value.stream === 'stdout')
  assert.deepEqual(JSON.parse(leaseReceipt.value.text), { ok: true, protocol: 2, mode: 'lease', token })

  const save = async (text: string, expect: ExpectedRoot, revision: number) => {
    const reference = await historyObject(new TextEncoder().encode(text))
    const requestId = randomUUID()
    const request = { ...scope, op: 'save', module_token: token, request_id: requestId, expect, generation,
      checkpoint: { v: 1, ok: true, source_session: session, revision, checksum: String(revision).repeat(64),
        counts: { questions: 0, answers: 0, steps: 1 } }, savedAt: Date.now(), object: reference }
    return { requestId, result: await runHistory(engine, 'save', request, { reference, text }) }
  }
  const objects = join(config, 'state/track/v3', store, 'objects')
  const locks = join(config, 'state/track/locks')
  const text = '{"note":"Check ~/.claude/settings.json"}'
  let latest: ExpectedRoot = { absent: true }

  if (mode === 'roundtrip') {
    const first = await save(text, { absent: true }, 1)
    assert.equal(first.result.kind, 'ok', 'real first save receipt')
    assert.equal(first.result.response.seq, 1)
    const loaded = await read()
    assert.equal(loaded.kind, 'ok', 'real read receipt')
    assert.equal(loaded.body, text, 'real read returns the saved body')
    const digest = loaded.response.root_sha256
    assert.equal(typeof digest, 'string')
    const expect = { seq: 1, root_sha256: digest as string }
    const second = await save('{"note":"second"}', expect, 2)
    assert.equal(second.result.kind, 'ok', 'real second save receipt')
    assert.equal(second.result.response.seq, 2)
    const resolved = await runHistory(engine, 'resolve', { ...scope, op: 'resolve', module_token: token,
      request_id: second.requestId, expect, resolve_id: randomUUID() })
    assert.equal(resolved.kind, 'ok', 'real resolve receipt')
    assert.equal(resolved.response.outcome, 'committed')
    assert.equal(resolved.response.root_sha256, second.result.response.root_sha256)
    const stale = await save('{"note":"stale"}', expect, 3)
    assert.equal(stale.result.kind, 'refused', 'stale save is refused before writing')
    const final = await read()
    assert.equal(final.kind, 'ok')
    assert.equal(final.body, '{"note":"second"}', 'refused write leaves the second body')
    assert.equal(readdirSync(objects).length, 2, 'only the two successful objects were published')
    const finalDigest = final.response.root_sha256
    assert(typeof finalDigest === 'string')
    latest = { seq: 2, root_sha256: finalDigest }
  }

  if (mode === 'non-object') {
    const invalid = await save('[]', { absent: true }, 1)
    assert.equal(invalid.result.kind, 'refused')
    assert.deepEqual(operations, [], 'non-object failure occurs before writing an object')
  }

  // Keep the timeout on an existing root as well as the isolated first-write case.
  if (mode === 'before-write' || mode === 'during-write' || (mode === 'roundtrip' && requested === 'all')) {
    const blocked = pause()
    const published = readdirSync(objects).sort()
    operations.length = 0
    if (mode === 'before-write') io.pauseRead = blocked.wait
    else io.pauseWrite = blocked.wait
    const startedAt = performance.now()
    const pending = save('{"note":"cancelled"}', latest, 'seq' in latest ? latest.seq + 1 : 1)
    await Promise.race([blocked.reached, pending.then(({ result }) => {
      throw new Error('save never reached the blocked I/O: ' + JSON.stringify(result))
    })])
    if (mode === 'before-write') {
      assert(io.expire, 'the save armed its deadline')
      io.expire()
    }
    const { result } = await pending
    if (mode !== 'before-write') assert(performance.now() - startedAt >= 7990, 'real eight-second timeout elapsed')
    assert.equal(result.kind, 'pending', 'deadline leaves the save pending')
    assert.match(result.cause, /receipt timed out/)
    blocked.resume()
    await setImmediate()
    assert.deepEqual(operations, mode === 'before-write' ? [] : ['write'], 'cancelled save starts no write or rename after its deadline')
    assert.deepEqual(readdirSync(objects).sort(), published, 'cancelled save leaves no new object or temporary file')
    const active = children.at(-1)
    assert(active, 'the save started its helper')
    await active.stop()
    assert.equal(readdirSync(locks).some(name => name.startsWith('.history-')), false, 'cancelled save leaves no native grant')
  }
}

assert(requested === 'all' || modes.some(mode => mode === requested), 'unknown check mode')
for (const mode of modes) {
  if (requested !== 'all' && requested !== mode) continue
  const config = realpathSync(mkdtempSync(join(tmpdir(), 'track-history-native-')))
  const children: Child[] = []
  try {
    await checkMode(mode, config, children)
    console.log(`real Track/Python history ${mode} passed (OS FIXTURE)`)
  } finally {
    await Promise.allSettled(children.map(child => child.stop()))
    rmSync(config, { recursive: true, force: true })
  }
}
