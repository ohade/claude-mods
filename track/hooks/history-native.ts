import { isPlainObject } from './history-receipts'

export const HISTORY_LEDGER_LIMIT = 1024 * 1024
export const HISTORY_STREAM_LIMIT = 4 * 1024 * 1024
const READ_LIMIT = HISTORY_STREAM_LIMIT
const STORE_LIMIT = READ_LIMIT + 64 * 1024
const RESPONSE_LIMIT = READ_LIMIT - 64 * 1024
const STORE = /^(plugins|cowork_plugins)--([a-z0-9_-]{1,64}-[0-9a-f]{12})$/
const DIGEST = /^[0-9a-f]{64}$/
const utf8 = new TextEncoder()

export type HistoryObject = { checksum: string; bytes: number }
export type HistorySave = { reference: HistoryObject; text: string }
export type HistoryNativeFiles = {
  readBytes(path: string, length: number, offset: number): Promise<Uint8Array>
  write(path: string, text: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  remove(path: string): Promise<void>
  isMissing(error: unknown): boolean
}

export async function historyObject(bytes: Uint8Array): Promise<HistoryObject> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
  return { bytes: bytes.length, checksum: Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('') }
}

export const isHistoryObject = (value: unknown): value is HistoryObject =>
  isPlainObject(value) && typeof value.checksum === 'string' && DIGEST.test(value.checksum)
  && typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && value.bytes <= HISTORY_LEDGER_LIMIT

type NativeGrant = { nonce: string } & Record<string, unknown>

export function parseNativeGrant(line: string, op: string, requestId: unknown): NativeGrant | undefined {
  const grant: unknown = JSON.parse(line)
  if (!isPlainObject(grant) || grant.phase !== 'native') return undefined
  if (grant.protocol !== 3 || grant.op !== op || grant.request_id !== requestId
      || typeof grant.nonce !== 'string' || !DIGEST.test(grant.nonce)) {
    throw new Error('invalid native history receipt')
  }
  return { ...grant, nonce: grant.nonce }
}

// JSON.parse checks syntax. The key scan preserves the helper's refusal of
// duplicates, including keys written with different escape sequences.
function parseObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text)
  if (!isPlainObject(parsed)) throw new Error('history content is not a JSON object')
  const scopes: Array<Set<string> | undefined> = []
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}\[\]]/g)) {
    if (token === '{') scopes.push(new Set())
    else if (token === '[') scopes.push(undefined)
    else if (token === '}' || token === ']') scopes.pop()
    else if (colon !== undefined && quoted !== undefined) {
      const key: string = JSON.parse(quoted)
      const current = scopes.at(-1)
      if (current?.has(key) === true) throw new Error('duplicate JSON key')
      current?.add(key)
    }
  }
  return parsed
}

function decode(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8').decode(bytes)
  const encoded = utf8.encode(text)
  if (encoded.length !== bytes.length || !encoded.every((byte, index) => byte === bytes[index])) {
    throw new Error('history content is not valid UTF-8')
  }
  return text
}

export async function nativeBind(files: HistoryNativeFiles, config: string, candidates: unknown, nonce: unknown): Promise<string[]> {
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 4
      || typeof nonce !== 'string' || !DIGEST.test(nonce)) throw new Error('invalid history bind grant')
  const matches: string[] = []
  for (const key of candidates) {
    const parts = typeof key === 'string' ? STORE.exec(key) : null
    if (parts === null) throw new Error('invalid history store')
    const path = `${config}/${parts[1]}/store/${parts[2]}.json`
    const first = await files.readBytes(path, READ_LIMIT, 0)
    let bytes = first
    if (first.length === READ_LIMIT) {
      const tail = await files.readBytes(path, STORE_LIMIT - READ_LIMIT + 1, READ_LIMIT)
      if (first.length + tail.length > STORE_LIMIT) throw new Error('store identity unproven')
      bytes = new Uint8Array(first.length + tail.length)
      bytes.set(first)
      bytes.set(tail, first.length)
    }
    const binding = parseObject(decode(bytes))['v3:bind']
    if (isPlainObject(binding) && Object.keys(binding).length === 2 && binding.v === 1 && binding.nonce === nonce) matches.push(key)
  }
  return matches
}

const checkResponseSize = (text: string, metadataBytes: number): void => {
  if (metadataBytes + utf8.encode(JSON.stringify(text)).length - 2 > RESPONSE_LIMIT) throw new Error('history read response too large')
}

async function readBody(files: HistoryNativeFiles, path: string, reference: HistoryObject): Promise<string> {
  const bytes = await files.readBytes(path, reference.bytes + 1, 0)
  const actual = await historyObject(bytes)
  if (actual.bytes !== reference.bytes || actual.checksum !== reference.checksum) throw new Error('object checksum or size differs')
  const text = decode(bytes)
  parseObject(text)
  return text
}

type NativeHistoryBodyCall = {
  files: HistoryNativeFiles
  config: string
  store: unknown
  grant: NativeGrant
  signal: AbortSignal
  save?: HistorySave
}

// Ohad's choice, 2026-12-20: Track reads and writes ledger bodies itself so no
// helper receives their text. The cost he accepted: the store lock and metadata
// checks cannot tie Track's file calls to an already open directory. A folder
// swapped during a call can redirect it. The write is not fsynced, and rename
// replaces a file that appears at the final name after the existence check.
export async function nativeHistoryBody({ files, config, store, grant, signal, save }: NativeHistoryBodyCall): Promise<string | null> {
  if (typeof store !== 'string' || !STORE.test(store)
      || (grant.current !== null && !isHistoryObject(grant.current))
      || typeof grant.read_bytes !== 'number' || !Number.isSafeInteger(grant.read_bytes) || grant.read_bytes < 0) {
    throw new Error('invalid native history grant')
  }
  const directory = `${config}/state/track/v3/${store}/objects`
  const objectPath = (reference: HistoryObject) => `${directory}/${reference.checksum}.json`
  const previous = grant.current === null ? null : await readBody(files, objectPath(grant.current), grant.current)
  if (save === undefined) {
    if (previous !== null) checkResponseSize(previous, grant.read_bytes)
    return previous
  }

  checkResponseSize(save.text, grant.read_bytes)
  parseObject(save.text)
  const path = objectPath(save.reference)
  let existing: string | undefined
  try { existing = await readBody(files, path, save.reference) }
  catch (error) { if (!files.isMissing(error)) throw error }
  if (existing !== undefined) {
    if (existing !== save.text) throw new Error('existing history object differs')
    return previous
  }
  const temp = `${directory}/.${save.reference.checksum}.0.${grant.nonce.slice(0, 16)}.tmp`
  signal.throwIfAborted()
  try {
    await files.write(temp, save.text)
    signal.throwIfAborted()
    await files.rename(temp, path)
  } catch (error) {
    try { await files.remove(temp) }
    catch (cleanup) {
      if (!files.isMissing(cleanup)) throw new Error('history object temp cleanup failed', { cause: error })
    }
    throw error
  }
  if (await readBody(files, path, save.reference) !== save.text) throw new Error('published history object differs')
  return previous
}
