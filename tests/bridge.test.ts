import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TurnTracker } from '../src/link/turn.ts'
import { startWorker } from './worker.ts'

const session = '123e4567-e89b-42d3-a456-426614174000'
const event = (name: string, payload: Record<string, unknown>) => ({
  type: 'event',
  event: name,
  payload: { session_id: session, ...payload },
})

test('tracker collects a streamed reply bound to the acknowledged message', () => {
  const tracker = new TurnTracker(session)
  // Events before the acknowledgement are held, then bound by parent.
  tracker.feed(event('delta.text_append', { message_id: 'a1', parent_message_id: 'u1', text: 'おう、' }))
  tracker.feed(event('delta.text_append', { message_id: 'a1', parent_message_id: 'u1', text: '須戸。' }))
  tracker.acknowledge({ result: { message_id: 'u1', session_id: session, is_thread: true } })
  assert.equal(tracker.replyText(), 'おう、須戸。')
  assert.equal(tracker.complete(), false)
  tracker.feed(event('delta.message_done', {
    message_id: 'a1',
    parent_message_id: 'u1',
    display_text: 'おう、須戸。聞いてるぞ。',
  }))
  tracker.feed(event('task.status', { status: 'completed', parent_message_id: 'u1' }))
  assert.equal(tracker.replyText(), 'おう、須戸。聞いてるぞ。')
  assert.equal(tracker.complete(), true)
  assert.deepEqual(tracker.eventTypes, {
    'delta.text_append': 2,
    'delta.message_done': 1,
    'task.status': 1,
  })
})

test('tracker takes the final text from a message.assistant row without deltas', () => {
  const tracker = new TurnTracker(session)
  tracker.acknowledge({ result: { message_id: 'u1', session_id: session } })
  tracker.feed(event('agent.status', { activity_code: 'thinking', parent_message_id: 'u1' }))
  assert.equal(tracker.complete(), false)
  tracker.feed(event('message.assistant', {
    id: 'assistant-msg-a1',
    parent_message_id: 'u1',
    display_text_ready: true,
    transcript: {
      messages: [
        { id: 'assistant-msg-a1', role: 'assistant', content: [{ type: 'text', text: '返答だ。' }] },
      ],
    },
  }))
  tracker.feed(event('agent.status', { activity_code: 'idle', parent_message_id: 'u1' }))
  assert.equal(tracker.replyText(), '返答だ。')
  // No terminal task status: completion waits for the quiet period.
  assert.equal(tracker.complete(), false)
  assert.equal(tracker.complete(Date.now() + 3_001), true)
})

test('tracker ignores other sessions and foreign parents', () => {
  const tracker = new TurnTracker(session)
  tracker.acknowledge({ result: { message_id: 'u1', session_id: session } })
  tracker.feed({
    type: 'event',
    event: 'message.assistant',
    payload: { session_id: 'other-session', id: 'a9', display_text: '別チャット' },
  })
  tracker.feed(event('message.assistant', {
    id: 'a2',
    parent_message_id: 'someone-else',
    display_text: '他人の返答',
  }))
  tracker.feed(event('message.assistant', { id: 'a2', display_text: '他人の返答' }))
  assert.equal(tracker.replyText(), '')
  assert.equal(tracker.replyCount, 0)
})

test('bridge route is disabled without BRIDGE_TOKEN and authenticated with it', async (t) => {
  const post = (url: URL, token: string, body: unknown) =>
    fetch(new URL('/v1/bridge/ask', url), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const body = { session_id: session, message: 'おう' }

  const disabled = await startWorker()
  t.after(() => disabled.close())
  assert.equal((await post(disabled.url, 'anything', body)).status, 404)

  const enabled = await startWorker(undefined, { BRIDGE_TOKEN: 'BRIDGE_TOKEN-test' })
  t.after(() => enabled.close())
  assert.equal((await post(enabled.url, 'wrong', body)).status, 401)
  assert.equal((await post(enabled.url, 'BRIDGE_TOKEN-test', { session_id: 'nope' })).status, 400)
  assert.equal(
    (await post(enabled.url, 'BRIDGE_TOKEN-test', { ...body, extra: true })).status,
    400,
  )
})
