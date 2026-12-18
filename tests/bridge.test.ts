import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TurnTracker } from '../src/link/turn.ts'
import { stripUsageFooter } from '../src/bridge-page.ts'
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

test('usage footer is stripped from replies', () => {
  assert.equal(stripUsageFooter('おう、聞こえてるぜ。\n[usage] tokens=123'), 'おう、聞こえてるぜ。')
  assert.equal(stripUsageFooter('返事だ。\n\n[usage] x=1  '), '返事だ。')
  assert.equal(stripUsageFooter('[usage] only'), '')
  assert.equal(stripUsageFooter('途中の [usage] は残す\n次の行'), '途中の [usage] は残す\n次の行')
  assert.equal(stripUsageFooter('フッターなし'), 'フッターなし')
})

test('bridge page and assets are served without a token', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const page = await fetch(new URL('/bridge/', worker.url))
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type') ?? '', /text\/html/)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  const html = await page.text()
  assert.match(html, /押して喋る/)
  assert.match(html, /ja-JP/)
  assert.doesNotMatch(html, /BRIDGE_TOKEN-test/)
  for (const path of ['/bridge/manifest.webmanifest', '/bridge/icon.svg', '/bridge/sw.js']) {
    assert.equal((await fetch(new URL(path, worker.url))).status, 200, path)
  }
  const redirect = await fetch(new URL('/bridge', worker.url), { redirect: 'manual' })
  assert.equal(redirect.status, 302)
})

test('bridge session can be fixed server-side', async (t) => {
  const post = (url: URL, body: unknown) =>
    fetch(new URL('/v1/bridge/ask', url), {
      method: 'POST',
      headers: { Authorization: 'Bearer BRIDGE_TOKEN-test', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  const worker = await startWorker(undefined, {
    BRIDGE_TOKEN: 'BRIDGE_TOKEN-test',
    BRIDGE_SESSION_ID: session,
  })
  t.after(() => worker.close())
  // Message-only passes validation and reaches the inbox (no device paired in
  // the fixture, so the outcome is a 502 rather than a 400).
  assert.equal((await post(worker.url, { message: 'おう' })).status, 502)
  assert.equal((await post(worker.url, { session_id: session, message: 'おう' })).status, 502)
  const other = '223e4567-e89b-42d3-a456-426614174000'
  assert.equal((await post(worker.url, { session_id: other, message: 'おう' })).status, 400)

  // Without a fixed session, session_id is still required.
  const unfixed = await startWorker(undefined, { BRIDGE_TOKEN: 'BRIDGE_TOKEN-test' })
  t.after(() => unfixed.close())
  assert.equal((await post(unfixed.url, { message: 'おう' })).status, 400)
})

test('a settled reply counts even while the agent stays busy', () => {
  const tracker = new TurnTracker(session)
  tracker.acknowledge({ result: { message_id: 'u1', session_id: session } })
  tracker.feed(event('agent.status', { activity_code: 'thinking', parent_message_id: 'u1' }))
  assert.equal(tracker.replySettled(Date.now() + 10_000), false)
  tracker.feed(event('delta.message_done', {
    message_id: 'a1',
    parent_message_id: 'u1',
    display_text: 'おう、聞こえてるぜ。',
  }))
  // Busy with background work: strict completion never fires, settled does
  // after the quiet period.
  assert.equal(tracker.complete(Date.now() + 10_000), false)
  assert.equal(tracker.replySettled(), false)
  assert.equal(tracker.replySettled(Date.now() + 3_001), true)
})
