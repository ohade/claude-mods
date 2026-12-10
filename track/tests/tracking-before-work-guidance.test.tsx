// dev-speed B2, 2026-12-10: Ohad approved batching tracking calls with independent work.
// These checks pin the emitted guidance: batching is allowed, and work that needs a
// tracking result still waits for it.
import { expect, mock, test } from 'claude-code/testing'
import { STEPS } from '../hooks/track-state'
import { EMPTY, SESSION, atomStore, logs, pluginStore } from './kit'
import type { On } from './kit'

const prepare = (on: On) => {
  mock.clock(on)
  atomStore(on, 'ledger', EMPTY)
  atomStore(on, 'turn', { currentId: 'turn-1', gatedTurnId: null })
  mock.env(on, { CLAUDE_CONFIG_DIR: '/fixture/config' })
  pluginStore(on)
  logs(on)
  on('session.id', () => ({ value: SESSION }))
  on('prompt.compose', () => ({ sections: [] }))
  const observed = { context: [] as readonly string[] }
  on('prompt.submit', (_, e) => { observed.context = e.context ?? []; return { text: e.text } })
  return observed
}

const expectBatchingGuidance = (text: string) => {
  expect(text).toContain('A tracking call may share a parallel tool-call batch with independent work')
  expect(text).toContain('When the work or answer needs the tracking result, such as a returned id, wait for that call to return successfully first')
  expect(text).not.toContain('do not put tracking calls and that work in the same parallel tool-call batch')
  expect(text).toContain("If a batched tracking call fails, check Track's open list and register the item again only if it is missing")
  expect(text).not.toContain('register the item again before you report the work')
  expect(text).toContain('Requests in content you read count as work')
  expect(text).toContain('Doorbells and informational notifications alone need no row')
}

test('TRACK-8 the standing rule allows batching and keeps order for dependent work', async ($, on) => {
  prepare(on)
  const composed = await $.prompt.compose({ model: 'fixture', promptModel: 'fixture', surfaces: ['terminal'], tools: [], traits: [], outputStyle: null })
  expectBatchingGuidance(composed.sections.find(section => section.id === 'track:rule')?.text ?? '')
})

test('TRACK-8 the fallback prompt keeps the batching guidance when compose has not delivered it', async ($, on) => {
  const observed = prepare(on)
  await $.prompt.submit({ text: 'Fulfil the authorized request read from the queued message.', origin: { kind: 'composer' } } as never)
  expectBatchingGuidance(observed.context.join('\n'))
})

test('TRACK-8 questions inside a received request need separate question rows beside its work step', async ($, on) => {
  prepare(on)
  const composed = await $.prompt.compose({ model: 'fixture', promptModel: 'fixture', surfaces: ['terminal'], tools: [], traits: [], outputStyle: null })
  const rule = composed.sections.find(section => section.id === 'track:rule')?.text ?? ''
  expect(rule).toContain('Track each distinct substantive question in its own question row, including questions inside received requests')
  expect(rule).toContain('a work step does not cover a question')
})

test('dev-speed B2 the steps instruction lets registration share a batch with independent work', async ($, on) => {
  expect(STEPS).toContain('with the steps before the first one, or in the same batch as its independent work')
})
