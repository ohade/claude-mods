import { expect, mock, test } from 'claude-code/testing'
import type { Plugin } from 'claude-code/testing'
import { EMPTY, SESSION, atomStore, blobPool, logs, pluginStore } from './kit'
import type { Engine, On } from './kit'

// A button drawn by one mod keeps its press only when that mod draws a component the other
// places. An answer reply that Track asks for through $.prismantis.reply has no copy buttons, so
// Track must place Prismantis's reply component wherever Prismantis offers one.
const DRAWN = '5e5e5e5e-1111-4222-8333-444444444444'
const A1 = '5e5e5e5e-1111-4222-8333:A1'
const TEXT = 'Intro line.\n<!-- A1:start -->\n```text\nHi Dana.\n```\n<!-- A1:end -->\nOutro line.'
const answered = { id: 1, head: 'Question 1?', at: 1, turnId: 't1', status: 'answered', answerText: 'Answer 1.', answerRequestId: DRAWN, answerKey: A1, session_id: SESSION }

const nouns: Plugin['register'] = on => {
  on('engine.create', async (_$, e, next) => ({ ...(await next(e)), prismantis: { markdown: async () => undefined, reply: async () => undefined, tint: async () => undefined } }))
  on('prismantis.reply', async ($, e) => {
    const { Box, Text } = $.ui.resolve({ surface: e.surface, component: 'AssistantMessage' })
    return { value: <Box key="old-frame" flexDirection="column">{e.segments.map(segment => <Text key={segment.key}>{segment.text}</Text>)}</Box> }
  })
}

const withComponent: Plugin = {
  name: 'prismantis',
  register(on) {
    on('engine.create', async (_$, e, next) => ({ ...(await next(e)), prismantis: { markdown: async () => undefined, reply: async () => undefined, tint: async () => undefined } }))
    on('prismantis.reply', async ($, e) => {
      const { Text } = $.ui.resolve({ surface: e.surface, component: 'AssistantMessage' })
      return { value: <Text key="old-frame">old way</Text> }
    })
    on('ui.render', { plugin: 'prismantis', component: 'reply' }, ($, e) => {
      const { Box, Button, Text } = $.ui.resolve(e)
      const drawn = e.props as { text: string; isFirstOfReply: boolean; columns: number; segments: { kind: string; key: string; text: string }[] }
      $.ui.log(`placed ${e.requestId} ${JSON.stringify([drawn.isFirstOfReply, drawn.columns, drawn.segments.map(segment => [segment.kind, segment.key, segment.text])])}`, { to: 'debug' })
      return (
        <Box key="placed-frame" flexDirection="column">
          {drawn.segments.map(segment => <Text key={segment.key}>{segment.text}</Text>)}
          <Button key="copy" label="copy" onPress={press => $.ui.copy({ text: 'Hi Dana.', surface: press.surface })} />
        </Box>
      )
    })
  },
}

const withoutComponent: Plugin = { name: 'prismantis', register: nouns }

const prepare = (on: On) => {
  const clock = mock.clock(on)
  const held = { ...EMPTY, nextQuestionId: 2, questions: [answered], session_id: SESSION }
  blobPool(on)
  atomStore(on, 'ledger', held)
  atomStore(on, 'renders', { session: null, rows: [] } as { session: string | null; rows: [string, string][] })
  pluginStore(on, { [`s:${SESSION}`]: { v: 1, savedAt: 1, ledger: held } })
  on('session.id', () => ({ value: SESSION }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__track__${e.name}` } }))
  on('ui.panes', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', { component: 'AssistantMessage' }, (_, e) => ({ type: 'Text', props: {}, children: [e.props.text] }))
  const copies: string[] = []
  on('ui.copy', (_, e) => {
    copies.push(e.text)
    return { value: { isCopied: true as const } }
  })
  return { clock, copies, lines: logs(on) }
}

const drawReply = ($: Engine) => $.ui.mount({ plugin: 'track', surface: 'terminal', component: 'AssistantMessage', requestId: DRAWN, viewport: { columns: 100, rows: 40 }, props: { text: TEXT, isFirstOfReply: true, onScreen: null } } as never)

test('an answer reply places the Prismantis reply component, so its copy button works', { plugins: [withComponent] }, async ($, on) => {
  const fixture = prepare(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await drawReply($)
  await fixture.clock.settle()
  expect(await ui.find({ key: 'placed-frame' })).toBeDefined()
  expect(await ui.find({ key: 'old-frame' })).toBeUndefined()
  await ui.press({ plugin: 'prismantis', key: 'copy' })
  expect(fixture.copies).toEqual(['Hi Dana.'])
  const placed = fixture.lines.filter(line => line.startsWith('placed ')).at(-1)!.split(' ')
  expect(placed[1]).toBe(DRAWN)
  const [isFirst, columns, segments] = JSON.parse(placed.slice(2).join(' ')) as [boolean, number, [string, string, string][]]
  expect([isFirst, columns]).toEqual([true, 100])
  expect(segments.map(([kind]) => kind)).toEqual(['markdown', 'markdown', 'note', 'markdown'])
  expect(segments[1]![1]).toBe(`answer:${A1}`)
  expect(segments[1]![2]).toContain('Hi Dana.')
})

test('an answer reply keeps the Prismantis frame when Prismantis offers no reply component yet', { plugins: [withoutComponent] }, async ($, on) => {
  const fixture = prepare(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await drawReply($)
  await fixture.clock.settle()
  expect(await ui.find({ key: 'old-frame' })).toBeDefined()
  expect(JSON.stringify(await ui.drawn())).toContain('Hi Dana.')
})
