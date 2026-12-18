// Follows one request through Muse's /chat/subscribe event stream to its reply text.
//
// The event semantics (names, final-text rules, completion rule) follow
// muse_turn.py in facebookincubator/muse-gadget-sdk (Apache-2.0), reduced to
// the dedicated-side-chat case this Worker needs: the gadget owns the chat,
// so every event on the session belongs to the current turn, and replies are
// bound by their parent chain to the acknowledged user message when present.

const REPLY_QUIET_MS = 3_000
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'errored', 'cancelled', 'canceled'])
const STATUS_EVENTS = new Set(['agent.status', 'task.status'])
const MESSAGE_EVENTS = new Set([
  'delta.message_start',
  'delta.text_append',
  'delta.message_done',
  'message.assistant',
])
const MAX_TEXT_BYTES = 64 * 1024
const MAX_MESSAGES = 32
const MAX_PENDING_EVENTS = 64
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ud800-\udfff]/g
const CANONICAL_ROW_PREFIX = 'assistant-msg-'

const stripControls = (text: string) => text.replace(CONTROL_CHARACTERS, '')
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const asString = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

function bareMessageId(messageId: unknown): string | undefined {
  if (typeof messageId !== 'string' || !messageId) return undefined
  if (messageId.startsWith(CANONICAL_ROW_PREFIX))
    return messageId.slice(CANONICAL_ROW_PREFIX.length) || undefined
  return messageId
}

function replyTexts(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((item) =>
    isRecord(item) &&
    item.type === 'text' &&
    typeof item.text === 'string' &&
    item.text &&
    !(typeof item.recipient === 'string' && item.recipient.trim().toLowerCase() === 'commentary')
      ? [item.text]
      : [],
  )
}

function ownTranscriptText(value: unknown, messageId: string): string | undefined {
  if (typeof value === 'string') return value
  if (!isRecord(value) || !Array.isArray(value.messages)) return undefined
  const wanted = bareMessageId(messageId)
  const own = value.messages.filter(
    (message) =>
      isRecord(message) && message.role === 'assistant' && bareMessageId(message.id) === wanted,
  )
  const last = own[own.length - 1]
  if (!isRecord(last) || !Array.isArray(last.content)) return undefined
  return replyTexts(last.content).join('\n')
}

function finalText(payload: Record<string, unknown>, messageId: string): string | undefined {
  if (typeof payload.display_text === 'string') return payload.display_text
  const transcript = ownTranscriptText(payload.transcript, messageId)
  if (transcript !== undefined) return transcript
  return typeof payload.content === 'string' && payload.content ? payload.content : undefined
}

export type ReplyState = { messageId: string; text: string; streamed: string; done: boolean }

export class TurnTracker {
  acknowledged = false
  busy = false
  taskFinished = false
  lastActivity = Date.now()
  /** Event names seen on this session, for diagnostics. Names only, never bodies. */
  readonly eventTypes: Record<string, number> = {}
  private userIds = new Set<string>()
  private replies = new Map<string, ReplyState>()
  private replyKeys = new Map<string, string>()
  private ignored = new Set<string>()
  private pending: Record<string, unknown>[] = []
  private runningTaskIds = new Set<string>()

  constructor(private readonly sessionId: string) {}

  /** Bind the turn to the user message in the /chat/stream acknowledgement. */
  acknowledge(response: unknown) {
    if (!isRecord(response)) throw new Error('Muse returned an invalid chat acknowledgement')
    const result = isRecord(response.result) ? response.result : response
    const userIds = [result.message_id, result.reply_to_message_id].flatMap((value) =>
      asString(value) ? [value as string] : [],
    )
    if (!userIds.length) throw new Error('Muse chat acknowledgement omitted the user message ID')
    if (result.session_id !== undefined && result.session_id !== this.sessionId)
      throw new Error('Muse acknowledged a different side chat')
    this.userIds = new Set(userIds)
    this.acknowledged = true
    const held = this.pending
    this.pending = []
    for (const event of held) this.feed(event)
  }

  feed(event: unknown) {
    if (!isRecord(event) || event.type !== 'event' || !isRecord(event.payload)) return
    const payload = event.payload
    const eventSession = asString(payload.session_id) ?? asString(event.session_id)
    if (eventSession && eventSession !== this.sessionId) return
    const name = asString(event.event)
    if (!this.acknowledged) {
      if (this.pending.length >= MAX_PENDING_EVENTS)
        throw new Error('Too many chat events before Muse acknowledged the turn')
      this.pending.push(event)
      return
    }
    if (name) this.eventTypes[name] = (this.eventTypes[name] ?? 0) + 1
    if (name && STATUS_EVENTS.has(name)) this.status(name, payload)
    else if (name && MESSAGE_EVENTS.has(name)) this.message(name, event, payload)
  }

  /** Muse is done answering: every reply done and idle, finished, or quiet. */
  complete(now = Date.now()) {
    return (
      this.acknowledged &&
      !this.busy &&
      [...this.replies.values()].every((reply) => reply.done) &&
      (this.taskFinished || now - this.lastActivity >= REPLY_QUIET_MS)
    )
  }

  /**
   * A finished reply followed by quiet, regardless of agent busyness. The
   * dedicated chat's agent may stay busy with background work (subagents,
   * scheduled jobs) long after answering, so the voice bridge must not wait
   * for idle once a complete reply has settled.
   */
  replySettled(now = Date.now()) {
    return (
      this.acknowledged &&
      this.replies.size > 0 &&
      [...this.replies.values()].every((reply) => reply.done && reply.text.trim()) &&
      now - this.lastActivity >= REPLY_QUIET_MS
    )
  }

  /** The reply text so far, in arrival order. Empty until a reply carries text. */
  replyText() {
    return [...this.replies.values()]
      .map((reply) => reply.text.trim())
      .filter(Boolean)
      .join('\n')
  }

  get replyCount() {
    return this.replies.size
  }

  private status(name: string, payload: Record<string, unknown>) {
    const activity = asString(payload.activity_code)
    const status = asString(payload.status)
    const parent = asString(payload.reply_to_message_id) ?? asString(payload.parent_message_id)
    const parentKey = parent ? this.replyKeys.get(bareMessageId(parent) ?? '') : undefined
    const explicitlyLinked = (parent !== undefined && this.userIds.has(parent)) || parentKey !== undefined
    const terminal = status !== undefined && TERMINAL_TASK_STATUSES.has(status)
    const taskId = asString(payload.task_id)
    if (name === 'task.status') {
      if (terminal && !explicitlyLinked && !(taskId && this.runningTaskIds.has(taskId))) return
      if (status === 'running' && taskId) this.runningTaskIds.add(taskId)
      if (terminal && taskId) this.runningTaskIds.delete(taskId)
      if (status !== undefined) this.taskFinished = terminal && this.runningTaskIds.size === 0
    }
    if (activity !== undefined)
      this.busy = !['', 'online', 'idle'].includes(activity) && !TERMINAL_TASK_STATUSES.has(activity)
    else if (status !== undefined) this.busy = status !== '' && status !== 'idle' && !terminal
    if (this.runningTaskIds.size) {
      this.taskFinished = false
      this.busy = true
    } else if (name === 'task.status' && this.taskFinished) this.busy = false
    this.lastActivity = Date.now()
  }

  private message(name: string, event: Record<string, unknown>, payload: Record<string, unknown>) {
    const messageId =
      asString(payload.message_id) ?? asString(event.message_id) ?? asString(payload.id)
    const identity = bareMessageId(messageId)
    if (!messageId || !identity || payload.role === 'user') return
    let parent = asString(payload.reply_to_message_id) ?? asString(payload.parent_message_id)
    const key = this.replyKeys.get(identity) ?? messageId
    let reply = this.replies.get(key)
    if (bareMessageId(parent) === identity) parent = undefined
    const parentKey = parent ? this.replyKeys.get(bareMessageId(parent) ?? '') : undefined
    if (parent && !this.userIds.has(parent) && parentKey === undefined) {
      if (!reply) this.ignored.add(identity)
      return
    }
    if (!reply) {
      if (this.ignored.has(identity)) return
      if (this.replies.size >= MAX_MESSAGES) throw new Error('Muse returned too many messages')
      reply = { messageId, text: '', streamed: '', done: false }
    }
    let { text, streamed, done } = reply
    if (name === 'delta.text_append' && typeof payload.text === 'string' && payload.text && !done) {
      const delta = stripControls(payload.text)
      text += delta
      streamed += delta
    }
    if (name === 'message.assistant' || (name === 'delta.message_done' && !done)) {
      const ready = name === 'delta.message_done' || payload.display_text_ready !== false
      const completed = finalText(payload, reply.messageId)
      if (completed !== undefined && (ready || (completed && !done))) text = stripControls(completed)
      if (ready) done = true
    }
    if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES)
      throw new Error('Muse returned more than 64 KiB of reply text')
    this.replies.set(key, { messageId: reply.messageId, text, streamed, done })
    this.replyKeys.set(identity, key)
    this.lastActivity = Date.now()
  }
}
