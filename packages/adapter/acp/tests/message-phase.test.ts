import { expect, test } from 'bun:test'
import type { AhpEventPayload, SessionState } from '@anureo/protocol'
import type { SessionEventSink } from '@anureo/sdk'
import { AcpUpdateMapper } from '../src/mapping'

function createMapper() {
  const events: AhpEventPayload[] = []
  const sink = { emit: async (event: AhpEventPayload) => { events.push(event) } } as SessionEventSink
  const mapper = new AcpUpdateMapper(sink, () => 'turn', () => ({} as SessionState), () => {}, false)
  const say = (messageId: string, text: string) => mapper.update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } })
  const phases = () => Object.fromEntries(events.flatMap((event) => event.type === 'item/completed' && event.payload.item.type === 'agentMessage'
    ? [[event.payload.item.id.replace('agent_message_chunk:', ''), event.payload.item.phase]]
    : []))
  return { events, mapper, say, phases }
}

test('agent text is commentary while streaming and only the last message becomes final at turn end', async () => {
  const { events, mapper, say, phases } = createMapper()
  await say('a', 'Let me look at the repo.')
  await mapper.update({ sessionUpdate: 'tool_call', toolCallId: 'read', kind: 'read', title: 'Read' })
  await say('b', 'Now running the tests.')
  await mapper.update({ sessionUpdate: 'tool_call', toolCallId: 'test', kind: 'execute', title: 'Test' })
  await say('c', 'All tests pass.')

  const started = events.flatMap((event) => event.type === 'item/started' && event.payload.item.type === 'agentMessage' ? [event.payload.item.phase] : [])
  expect(started).toEqual(['commentary', 'commentary', 'commentary'])
  expect(events.some((event) => event.type === 'item/completed' && event.payload.item.type === 'agentMessage')).toBe(false)

  await mapper.complete()
  expect(phases()).toEqual({ a: 'commentary', b: 'commentary', c: 'final' })
})

test('a trailing empty agent message does not take the final phase from the real answer', async () => {
  const { mapper, say, phases } = createMapper()
  await say('answer', 'Done.')
  await say('empty', '  ')
  await mapper.complete()
  expect(phases()).toEqual({ answer: 'final', empty: 'commentary' })
})

test('a single agent message is the final answer', async () => {
  const { mapper, say, phases } = createMapper()
  await say('only', 'Hello')
  await mapper.complete()
  expect(phases()).toEqual({ only: 'final' })
})

test('a turn without agent text publishes no final message', async () => {
  const { events, mapper } = createMapper()
  await mapper.update({ sessionUpdate: 'tool_call', toolCallId: 'x', kind: 'execute', title: 'Run' })
  await mapper.complete()
  expect(events.some((event) => event.type === 'item/completed' && event.payload.item.type === 'agentMessage')).toBe(false)
})

test('anonymous ACP text keeps its position around tool calls', async () => {
  const { events, mapper } = createMapper()
  const message = (text: string) => mapper.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  const thought = (text: string) => mapper.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
  const tool = (toolCallId: string) => mapper.update({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', title: toolCallId })

  await thought('First thought')
  await message('I will check.')
  await tool('first')
  await tool('second')
  await thought('Next thought')
  await message('Progress')
  // Late updates to an existing tool do not break the current message.
  await mapper.update({ sessionUpdate: 'tool_call_update', toolCallId: 'first', status: 'completed' })
  await message(' update')
  await tool('third')
  await message('Done.')
  await mapper.complete()

  const completed = new Map(events.flatMap(event => event.type === 'item/completed' ? [[event.payload.item.id, event.payload.item]] : []))
  const timeline = events.flatMap(event => {
    if (event.type !== 'item/started') return []
    const item = completed.get(event.payload.item.id)
    if (item?.type === 'agentMessage') return [[item.phase, item.text]]
    if (item?.type === 'reasoning') return [[item.type, item.text]]
    if (item?.type === 'toolCall') return [[item.type, item.id]]
    return []
  })
  expect(timeline).toEqual([
    ['reasoning', 'First thought'], ['commentary', 'I will check.'],
    ['toolCall', 'first'], ['toolCall', 'second'],
    ['reasoning', 'Next thought'], ['commentary', 'Progress update'],
    ['toolCall', 'third'], ['final', 'Done.'],
  ])
  expect(events.findIndex(event => event.type === 'item/completed' && event.payload.item.type === 'reasoning'))
    .toBeLessThan(events.findIndex(event => event.type === 'item/started' && event.payload.item.id === 'first'))
})
