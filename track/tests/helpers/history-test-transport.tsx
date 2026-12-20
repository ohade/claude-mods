import type { ProcessRunResult } from 'claude-code'
import type { On } from '../kit'

type HistoryObject = { checksum: string; bytes: number }
type Completion = { ok: boolean; matches?: string[] }
type TransportOptions = {
  readReference?: (reference: HistoryObject) => HistoryObject
  bindCandidates?: (store: string, nonce: string) => Record<string, string>
  completionExitCode?: (op: string) => number
  onSilentSave?: () => void
}

async function referenceOf(text: string): Promise<HistoryObject> {
  const bytes = new Uint8Array(new TextEncoder().encode(text))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return { bytes: bytes.length, checksum: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') }
}

export type HistoryModelInput = {
  argv: readonly string[]
  request: Record<string, unknown>
  wire: Record<string, unknown>
  env: Record<string, string> | undefined
}

// The transport models files. The existing logical ledger oracle runs inside
// the test process and receives content from those files.
export function historyTestTransport(on: On, config: string,
  model: (input: HistoryModelInput) => Promise<ProcessRunResult> | ProcessRunResult, options: TransportOptions = {}) {
  const files = new Map<string, string>()
  const completions = new Map<string, { op: string; finish: (answer: Completion) => void }>()
  const current = new Map<string, HistoryObject>()
  const encoder = new TextEncoder()
  const ns = (store: unknown) => config + '/state/track/v3/' + String(store) + '/objects'
  const objects = /\/state\/track\/v3\/[^/]+\/objects\/[^/]+$/
  const readPaths = /(?:\/state\/track\/v3\/[^/]+\/objects\/|\/(?:cowork_)?plugins\/store\/)[^/]+$/
  on('fs.read', { path: readPaths }, (_, event) => {
    const text = files.get(event.path)
    if (text === undefined) return { deny: 'ENOENT: fixture history file is missing' }
    const offset = event.offset ?? 0
    const end = event.length === undefined ? undefined : offset + event.length
    const binary = () => Array.from(encoder.encode(text).subarray(offset, end), byte => String.fromCharCode(byte)).join('')
    return { value: event.as === 'bytes' ? { base64: btoa(binary()) } : text }
  })
  on('fs.write', { path: objects }, (_, event) => {
    files.set(event.path, event.text)
    return { value: undefined }
  })
  on('fs.rename', { from: objects, to: objects }, (_, event) => {
    const text = files.get(event.from)
    if (text === undefined) return { deny: 'ENOENT: fixture history temporary file is missing' }
    files.set(event.to, text)
    files.delete(event.from)
    return { value: undefined }
  })
  on('fs.remove', { path: objects }, (_, event) =>
    files.delete(event.path) ? { value: undefined } : { deny: 'ENOENT: fixture history file is missing' })
  on('process.run', { argv: /\/hooks\/history\.py$/ }, async (_, event) => {
    const wire: Record<string, unknown> = JSON.parse(event.init?.stdin ?? '{}')
    if (wire.op === 'complete') {
      const completion = completions.get(String(wire.nonce))
      if (completion === undefined) return { deny: 'fixture completion has no active history grant' }
      completion.finish(wire.answer as Completion)
      return { value: { exitCode: options.completionExitCode?.(completion.op) ?? 0, stdout: JSON.stringify({ ok: true, protocol: 3, op: 'complete', nonce: wire.nonce }) + '\n',
        stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return { value: await model({ argv: event.argv, request: wire, wire, env: event.init?.env }) }
  })
  on('process.spawn', { argv: /\/hooks\/history\.py$/ }, async function* (_, event, next) {
    const op = event.argv[2] ?? ''
    const onSilentSave = options.onSilentSave
    if (op === 'save' && onSilentSave !== undefined) {
      await new Promise<void>(resolve => {
        if (next.signal.aborted) resolve()
        else next.signal.addEventListener('abort', () => resolve(), { once: true })
        onSilentSave()
      })
      return { value: { code: null, signal: 'SIGTERM' } }
    }
    const wire: Record<string, unknown> = JSON.parse(event.input ?? '{}')
    const envelope = { protocol: 3, op, ...(wire.request_id !== undefined && { request_id: wire.request_id }) }
    const invoke = (request: Record<string, unknown>) => model({ argv: event.argv, request, wire, env: event.env })
    let receipt: ProcessRunResult | undefined
    let reference: HistoryObject | null = current.get(String(wire.session_id)) ?? null
    let candidates: string[] | undefined
    try {
      if ('ledger_text' in wire) throw new Error('fixture received body text in a helper request')
      if (op === 'bind' || op === 'read') {
        receipt = await invoke(wire)
        const response = JSON.parse(receipt.stdout)
        if (receipt.exitCode === 0 && response.ok === true && op === 'bind') {
          const store: string = response.store
          const bindings = options.bindCandidates?.(store, String(wire.nonce)) ?? { [store]: String(wire.nonce) }
          for (const [candidate, nonce] of Object.entries(bindings)) {
            const [kind, key] = candidate.split('--')
            files.set(config + '/' + kind + '/store/' + key + '.json', JSON.stringify({ 'v3:bind': { v: 1, nonce } }))
          }
          candidates = Object.keys(bindings)
        }
        if (receipt.exitCode === 0 && response.ok === true && response.state === 'valid') {
          const { ledger_text: text, ...metadata } = response
          if (typeof text === 'string') {
            reference = await referenceOf(text)
            reference = options.readReference?.(reference) ?? reference
            current.set(String(wire.session_id), reference)
            files.set(ns(wire.store) + '/' + reference.checksum + '.json', text)
          } else {
            reference = null
            current.delete(String(wire.session_id))
          }
          receipt = { ...receipt, stdout: JSON.stringify({ ...metadata, root: { ...metadata.root, object: reference } }) + '\n' }
        } else if (op === 'read') {
          reference = null
          current.delete(String(wire.session_id))
        }
      }
      if (candidates !== undefined || reference !== null || op === 'save') {
        const nonce = crypto.randomUUID().replaceAll('-', '').repeat(2)
        const ready = new Promise<Completion>(finish => completions.set(nonce, { op, finish }))
        const cancel = () => completions.get(nonce)?.finish({ ok: false })
        next.signal.addEventListener('abort', cancel, { once: true })
        let answer: Completion
        try {
          yield { stream: 'stdout', text: JSON.stringify({ ...envelope, phase: 'native', nonce,
            ...(candidates === undefined ? { current: reference, read_bytes: 1024 } : { candidates }) }) + '\n' }
          answer = await ready
        } finally {
          next.signal.removeEventListener('abort', cancel)
          completions.delete(nonce)
        }
        if (!answer.ok || (op === 'bind' && answer.matches?.length !== 1)) {
          const reason = answer.ok && answer.matches !== undefined && answer.matches.length > 1
            ? 'store identity ambiguous' : answer.ok ? 'store identity unproven' : 'native fixture refused'
          yield { stream: 'stdout', text: JSON.stringify({ ...envelope, ok: false, phase: 'precommit', reason }) + '\n' }
          return { value: { code: 1, signal: null } }
        }
      }
      if (op === 'save') {
        const { object: rawReference, ...metadata } = wire
        const object = rawReference as Partial<HistoryObject> | undefined
        if (object === undefined || typeof object.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(object.checksum)) {
          throw new Error('fixture save has no body reference')
        }
        const body = files.get(ns(wire.store) + '/' + object.checksum + '.json')
        if (body === undefined) throw new Error('fixture save has no published body')
        const actual = await referenceOf(body)
        if (actual.bytes !== object.bytes || actual.checksum !== object.checksum) throw new Error('fixture published body differs')
        receipt = await invoke({ ...metadata, ledger_text: body })
      }
      receipt ??= await invoke(wire)
    } catch (error) {
      yield { stream: 'stderr', text: String(error) }
      return { value: { code: 2, signal: null } }
    }
    if (receipt.isStdoutTruncated || receipt.isStderrTruncated) {
      const stream = receipt.isStderrTruncated ? 'stderr' : 'stdout'
      const text = ' '.repeat(1024 * 1024)
      for (let block = 0; block < 5; block++) yield { stream, text }
      return { value: { code: 2, signal: null } }
    }
    yield { stream: 'stdout', text: receipt.stdout }
    return { value: { code: receipt.exitCode, signal: null } }
  })
  return { files }
}
