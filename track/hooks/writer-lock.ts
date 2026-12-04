import { atom, update } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'
import { truncate } from './ledger-text'
import { configDir, writer, reason, noteEvent } from './track-state'
import type { LockStream } from './track-state'

export type WriteGrant = { config: string; token: string; id: string; nonce: string }
export type WriteContext = { stream: LockStream; grant: WriteGrant; phase: 'open' | 'sealed'; tainted: boolean }

export const closeLock = async (stream: LockStream): Promise<void> => { await stream.return({ code: null, signal: 'SIGTERM' }) }
// A lease waits up to 3 s (acquire_lock, write_transactions.py) for the session lock and a write
// grant up to STORE_WAIT_SECONDS (15 s) for other sessions' saves; each receipt deadline allows 2 s
// more for helper start-up, so a held lease arrives as its refusal, not as a timeout.
const RECEIPT_MS = { lease: 5000, write: 17000, guard: 1000 } as const
// write_transactions.py (protocol 2) refuses a lease with this reason while another live process
// holds the session lock past its 3 s wait.
export const LEASE_HELD_REASON = 'another loaded Track instance owns this session'
// It refuses with this reason when the holder runs in this same Claude process: the module instance
// a hot reload replaced, whose helper exits shortly after it.
export const LEASE_RELOAD_REASON = 'an earlier Track instance in this Claude process still holds this session'
export class LeaseHeldElsewhere extends Error {}
// This window's own earlier instance holds the lease, so no other-window notice applies.
export class LeaseHeldByReload extends LeaseHeldElsewhere {}
export const guardStates = new WeakMap<LockStream, 'live' | 'closed'>()
export const writeGrants = new WeakMap<LockStream, WriteGrant>()
export async function acquireLock($: EngineInterface, mode: 'lease' | 'write' | 'guard', session: string): Promise<LockStream> {
  const config = await configDir($)
  if (!config?.startsWith('/')) throw new Error('writer lock configuration unavailable')
  // The caller's worktree may have been removed while this session stayed open.
  const stream: LockStream = $.process.spawn({ argv: ['python3', `${$.plugin.root}/hooks/writer-lock.py`, mode, session, writer.token], cwd: $.plugin.root,
    env: { TRACK_LOCK_PROTOCOL: '2', CLAUDE_CONFIG_DIR: config } })
  // return() closes a live stream by design, so its result rejects on normal cleanup.
  void stream.result.catch(() => undefined)
  let deadline: Timer | undefined
  try {
    const reading = (async () => {
      let output = ''
      let received = 0
      while (true) {
        const chunk = await stream.next()
        if (chunk.done) throw new Error('writer lock returned no receipt')
        received += encodeURIComponent(chunk.value.text).replace(/%[0-9A-F]{2}/g, 'x').length
        if (received > 4096) throw new Error('writer lock receipt exceeded its limit')
        if (chunk.value.stream !== 'stdout') continue
        output += chunk.value.text
        try { return JSON.parse(output) as { ok?: boolean; protocol?: number; reason?: string; token?: string; mode?: string; state?: string; transaction?: { id?: unknown; nonce?: unknown } } | null }
        catch { /* A stdout chunk may end inside the JSON receipt. */ }
      }
    })()
    const expired = new Promise<never>((_, reject) => {
      deadline = $.clock.after(RECEIPT_MS[mode], () => reject(new Error('writer lock receipt timed out')))
    })
    const receipt = await Promise.race([reading, expired])
    if (mode === 'lease' && receipt?.ok === false && receipt.reason === LEASE_HELD_REASON) throw new LeaseHeldElsewhere(LEASE_HELD_REASON)
    if (mode === 'lease' && receipt?.ok === false && receipt.reason === LEASE_RELOAD_REASON) throw new LeaseHeldByReload(LEASE_RELOAD_REASON)
    if (receipt?.ok !== true || receipt.protocol !== 2 || receipt.token !== writer.token || receipt.mode !== mode) throw new Error(receipt?.reason ?? 'writer lock receipt is incompatible')
    if (mode === 'write') {
      const transaction = receipt.transaction
      if (typeof transaction?.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(transaction.id) ||
          typeof transaction.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(transaction.nonce)) throw new Error('writer lock transaction is incompatible')
      writeGrants.set(stream, { config, token: receipt.token, id: transaction.id, nonce: transaction.nonce })
    }
    if (mode === 'guard') {
      if (receipt.state !== 'closed' && receipt.state !== 'live') throw new Error('target lease state is unknown')
      guardStates.set(stream, receipt.state)
    }
    return stream
  } catch (error) {
    // A pending next() can also stall return() in the transport. Start child
    // termination, but do not hold the store lock waiting for an unknown guard.
    if (mode === 'guard') void closeLock(stream).catch(cleanup => $.ui.log(`track: timed-out guard release failed: ${reason(cleanup)}`, { to: 'debug' }))
    else await closeLock(stream).catch(() => undefined)
    throw error
  } finally {
    deadline?.cancel()
  }
}
export const writeContext = (stream: LockStream): WriteContext => {
  const grant = writeGrants.get(stream)
  if (grant === undefined) throw new Error('writer lock transaction is unavailable')
  return { stream, grant: { ...grant }, phase: 'open', tainted: false }
}
export const assertWriteOpen = (context: WriteContext): void => {
  if (context.phase === 'open') return
  context.tainted = true
  throw new Error('writer transaction is sealed')
}
// Taint survives caught errors and successful rollback. An open, tainted
// transaction may still repair its writes, but can never request completion.
export const transactionOperation = async <T,>(context: WriteContext, operation: () => Promise<T>): Promise<T> => {
  assertWriteOpen(context)
  try { return await operation() }
  catch (error) { context.tainted = true; throw error }
}
// Resolves true only after the acknowledgement and normal exit; callers that
// need no proof of completion ignore the value.
export async function finishWrite($: EngineInterface, context: WriteContext): Promise<boolean> {
  const { stream, grant } = context
  let deadline: Timer | undefined
  let confirmed = false
  try {
    assertWriteOpen(context)
    context.phase = 'sealed'
    if (context.tainted) return false
    // The request is the last durable action. Its own write is awaited before
    // starting the acknowledgement/normal-exit deadline.
    await $.fs.write(`${grant.config}/state/track/locks/tx/${grant.id}.${grant.nonce}.complete`, grant.nonce)
    const reading = (async () => {
      let output = ''
      let received = 0
      let acknowledged = false
      while (true) {
        const chunk = await stream.next()
        if (chunk.done) {
          if (!acknowledged || chunk.value.code !== 0 || chunk.value.signal !== null) throw new Error('writer completion needs its acknowledgement and normal exit')
          return
        }
        received += new TextEncoder().encode(chunk.value.text).length
        if (received > 4096) throw new Error('writer completion receipt exceeded its limit')
        if (chunk.value.stream !== 'stdout') continue
        output += chunk.value.text
        let receipt: { ok?: unknown; protocol?: unknown; mode?: unknown; token?: unknown; transaction?: { id?: unknown; nonce?: unknown } } | null
        try { receipt = JSON.parse(output) }
        catch { continue } // A stdout chunk may end inside the JSON receipt.
        if (acknowledged || receipt?.ok !== true || receipt.protocol !== 2 || receipt.mode !== 'completed' || receipt.token !== grant.token ||
            receipt.transaction?.id !== grant.id || receipt.transaction.nonce !== grant.nonce) throw new Error('writer completion receipt is incompatible')
        acknowledged = true
        output = ''
      }
    })()
    const expired = new Promise<never>((_, reject) => {
      deadline = $.clock.after(2000, () => reject(new Error('writer completion timed out')))
    })
    await Promise.race([reading, expired])
    confirmed = true
  } catch (error) {
    context.tainted = true
    $.ui.log(`track: completion-unconfirmed: ${truncate(reason(error), 200)}`, { to: 'debug' })
    noteEvent($, 'writer.completion_unconfirmed')
  } finally {
    deadline?.cancel()
    // return() also cancels a pending next() on a failed acknowledgement.
    // Its cancellation result is never evidence that the helper exited normally.
    await closeLock(stream).catch(error => {
      $.ui.log(`track: writer lock cleanup failed: ${truncate(reason(error), 200)}`, { to: 'debug' })
      noteEvent($, 'writer.lock_cleanup_failed')
    })
  }
  return confirmed
}
export async function ensureWriter($: EngineInterface, session: string): Promise<void> {
  if (writer.session === session && writer.lease !== null) return
  const previous = writer.lease
  writer.lease = null
  writer.session = ''
  if (previous !== null) await closeLock(previous)
  await replayRememberedRefusal($, session)
  let lease: LockStream
  try { lease = await acquireLock($, 'lease', session) }
  catch (error) {
    if (error instanceof LeaseHeldElsewhere) await rememberAndReportRefusal($, session, error)
    throw error
  }
  heldElsewhere.delete(session)
  writer.lease = lease
  writer.session = session
  // The helper owns the flock for the lifetime of this stream. An exited
  // helper cannot authorize a later write, even when the session id is equal.
  const ended = () => {
    if (writer.lease !== lease) return
    writer.lease = null
    writer.session = ''
    $.ui.log('track: writer lease ended; the next save must reacquire it', { to: 'debug' })
  }
  // HookStream.result settles only after the iterator reaches its end. Keep
  // reading the live stream so an exit is observed between saving calls.
  void (async () => {
    try {
      for await (const chunk of lease) {
        if (chunk.text.trim() !== '') $.ui.log(`track: writer lease ${chunk.stream}: ${truncate(chunk.text, 200)}`, { to: 'debug' })
      }
    } catch (error) {
      if (writer.lease === lease) {
        $.ui.log(`track: writer lease failed: ${reason(error)}`, { to: 'debug' })
        noteEvent($, 'writer.lease_failed')
      }
    } finally { ended() }
  })()
}

// Declared after ensureWriter: tests/helpers/check_cwd_spawn.ts compiles closeLock through
// acquireLock without the engine, so no atom may sit between them.
// A refused lease is remembered for 30 s per session. While the other window stays open, each
// later prompt or save here would otherwise wait 3 s for the same refusal. A refusal by this
// process's earlier instance is remembered for 5 s only: that helper exits soon after the reload.
const HELD_ELSEWHERE_MS = 30_000
const HELD_BY_RELOAD_MS = 5_000
const heldElsewhere = new Map<string, { until: number; byReload: boolean }>()
// Where no clock answers (a unit test without a mock clock), nothing is remembered.
async function clockNow($: EngineInterface): Promise<number | undefined> {
  try { return await $.clock.now() } catch { return undefined }
}
// While a refusal is remembered for this session, throws it again without asking the helper.
async function replayRememberedRefusal($: EngineInterface, session: string): Promise<void> {
  const held = heldElsewhere.get(session)
  if (held === undefined || ((await clockNow($)) ?? Infinity) >= held.until) return
  throw held.byReload ? new LeaseHeldByReload(LEASE_RELOAD_REASON) : new LeaseHeldElsewhere(LEASE_HELD_REASON)
}
// Remembers a refused lease; another window's refusal also shows the other-window notice once.
async function rememberAndReportRefusal($: EngineInterface, session: string, refusal: LeaseHeldElsewhere): Promise<void> {
  const byReload = refusal instanceof LeaseHeldByReload
  const now = await clockNow($)
  if (now !== undefined) heldElsewhere.set(session, { until: now + (byReload ? HELD_BY_RELOAD_MS : HELD_ELSEWHERE_MS), byReload })
  if (!byReload) return markShared($, session)
  noteEvent($, 'writer.lease_held_by_reload')
  $.ui.log('track: an earlier Track instance in this Claude process still holds the save lock; saves retry in 5 s', { to: 'debug' })
}

// Sessions whose other-window notice was shown (PluginState['track']['shared']).
const shared = atom({ plugin: 'track', key: 'shared' } as const, [] as string[])

// A refused lease means another live process has this session open and holds its save lock. The
// person is told once per session: rows from this window save only after that window closes.
async function markShared($: EngineInterface, session: string): Promise<void> {
  let isNew = false
  await update($, shared, sessions => {
    isNew = !sessions.includes(session)
    return isNew ? [...sessions, session] : sessions
  })
  if (!isNew) return
  noteEvent($, 'writer.lease_held_elsewhere')
  $.ui.toast('track: this session is also open in another Claude window, which holds Track\'s save lock. Rows from this window are saved only after that window closes, so close the other window.')
}
