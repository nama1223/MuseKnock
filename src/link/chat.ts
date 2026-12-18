import type { Outcome } from '../delivery.ts'
import { sideChatId } from '../muse-device.ts'
import { TurnTracker } from './turn.ts'
import { startNoise } from './noise.ts'
import {
  bodyEnvelope,
  cancelEnvelope,
  ControlMessages,
  controlMessage,
  fragments,
  requestEnvelope,
  ResponseFrames,
} from './wire.ts'

export type Vm = { noiseHost: string; vmId: string; vmToken: string }

const controlStream = 1
const lookupStream = 2
const postStream = 3

function readPackets(socket: WebSocket, signal: AbortSignal) {
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      start(controller) {
        let stopped = false
        function stop() {
          if (stopped) return
          stopped = true
          controller.error(new Error('Muse Link connection ended'))
        }
        socket.addEventListener('message', ({ data }) => {
          if (stopped) return
          if (
            !(data instanceof ArrayBuffer) ||
            data.byteLength < 16 ||
            data.byteLength > 65_535 ||
            (controller.desiredSize ?? 0) <= 0
          ) {
            stop()
            return
          }
          controller.enqueue(new Uint8Array(data))
        })
        socket.addEventListener('close', () => {
          if (stopped) return
          stopped = true
          controller.close()
        })
        socket.addEventListener('error', stop)
        signal.addEventListener('abort', stop, { once: true })
        if (signal.aborted) stop()
      },
    },
    { highWaterMark: 32 },
  )
  const reader = stream.getReader()
  return async () => {
    const { value, done } = await reader.read()
    if (done) throw new Error('Muse Link connection closed')
    return value
  }
}

async function openChannel(socket: WebSocket, signal: AbortSignal) {
  socket.binaryType = 'arraybuffer'
  const receive = readPackets(socket, signal)
  function send(data: Uint8Array<ArrayBuffer>) {
    signal.throwIfAborted()
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Muse Link connection closed')
    socket.send(data)
  }
  const handshake = await startNoise()
  send(handshake.message1)
  const keys = await handshake.finish(await receive())
  send(keys.message3)
  const frames = new ResponseFrames()
  return {
    async write(envelope: Uint8Array) {
      for (const part of fragments(envelope)) {
        send(await keys.encrypt(part))
      }
    },
    async read() {
      while (true) {
        const frame = frames.push(await keys.decrypt(await receive()))
        if (frame) return frame
      }
    },
  }
}

function subscribeRequest(stream: number, sessionId: string) {
  return requestEnvelope(
    stream,
    '/chat/subscribe',
    [
      ['Content-Type', 'application/json'],
      ['Accept', 'application/x-ndjson'],
      ['x-request-id', crypto.randomUUID()],
      ['x-app-id', 'musegadget'],
    ],
    new TextEncoder().encode(JSON.stringify({ session_id: sessionId })),
  )
}

function chatExists(status: number | undefined) {
  if (status === 404) return false
  if (status !== undefined && status >= 200 && status < 300) return true
  throw new Error('Side chat lookup failed')
}

export async function sendOverLink(
  socket: WebSocket,
  nodeId: string,
  sessionId: string,
  message: string,
  signal: AbortSignal,
): Promise<Outcome> {
  let failure: Outcome = 'not_sent'
  try {
    const { write, read } = await openChannel(socket, signal)
    const registration = crypto.randomUUID()
    await write(requestEnvelope(controlStream, '/link-control', []))
    await write(
      bodyEnvelope(
        controlStream,
        controlMessage({
          type: 'req',
          id: registration,
          method: 'link.register',
          params: {
            node_id: nodeId,
            display_name: 'MuseKnock',
            platform: 'linux',
            version: '0.1.0',
            device_family: 'gadget',
            model_id: 'museknock',
            metadata: { model_name: 'MuseKnock' },
            is_wakeup_supported: false,
            commands_v2: {},
          },
        }),
      ),
    )

    const messages = new ControlMessages()
    let awaitingStream = controlStream
    let chatStatus: number | undefined
    let chatBytes = 0
    let acknowledgement = ''
    const decoder = new TextDecoder('utf-8', { fatal: true })
    while (true) {
      const frame = await read()
      if (frame.stream !== controlStream && frame.stream !== awaitingStream) continue
      if (frame.reset) throw new Error('Muse reset an active Link stream')
      if (frame.stream === controlStream) {
        if (
          frame.ended ||
          (frame.status !== undefined && (frame.status < 200 || frame.status >= 300))
        ) {
          throw new Error('Muse closed the control stream')
        }
        for (const reply of messages.push(frame.body)) {
          if (reply.event === 'link.unpaired' || reply.event === 'node.unpaired')
            throw new Error('Device unpaired')
          if (awaitingStream !== controlStream || reply.id !== registration || reply.method !== undefined) continue
          if (reply.error || reply.ok === false)
            throw new Error('Muse rejected gadget registration')
          awaitingStream = lookupStream
          await write(subscribeRequest(lookupStream, sessionId))
        }
      } else if (frame.stream === lookupStream) {
        if (!chatExists(frame.status)) return 'side_chat_missing'
        if (!frame.ended) await write(cancelEnvelope(lookupStream))
        awaitingStream = postStream
        const headers: [string, string][] = [
          ['Content-Type', 'application/json'],
          ['x-request-id', crypto.randomUUID()],
          ['x-app-id', 'musegadget'],
        ]
        const body = new TextEncoder().encode(
          JSON.stringify({
            message,
            output_modality: 'text',
            device_id: nodeId,
            session_id: sessionId,
          }),
        )
        if (body.length <= 64 * 1024) {
          await write(requestEnvelope(postStream, '/chat/stream', headers, body))
        } else {
          await write(requestEnvelope(postStream, '/chat/stream', headers))
          for (let start = 0; start < body.length; start += 16 * 1024) {
            const end = Math.min(start + 16 * 1024, body.length)
            await write(bodyEnvelope(postStream, body.subarray(start, end), end === body.length))
          }
        }
        // The socket now has the complete request. Retrying after a lost acknowledgement could post twice.
        failure = 'unknown'
      } else {
        if (frame.status !== undefined) {
          if (chatStatus !== undefined || frame.status < 100 || frame.status > 599)
            throw new Error('Invalid Muse response status')
          if (frame.status === 429) return 'not_sent'
          chatStatus = frame.status
        }
        chatBytes += frame.body.length
        if (chatStatus === undefined || chatBytes > 1024 * 1024)
          throw new Error('Invalid Muse response body')
        acknowledgement += decoder.decode(frame.body, { stream: !frame.ended })
        if (frame.ended) {
          if (chatStatus < 200 || chatStatus >= 300) return 'unknown'
          const reply: unknown = JSON.parse(acknowledgement)
          return reply !== null && typeof reply === 'object' && !Array.isArray(reply)
            ? 'sent'
            : 'unknown'
        }
      }
    }
  } catch {
    return failure
  }
}

async function withLink<T>(
  vm: Vm,
  timeout: number,
  run: (socket: WebSocket, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  let socket: (WebSocket & { accept(): void }) | undefined
  try {
    const url = new URL('https://' + vm.noiseHost + '/v1/noise')
    url.searchParams.set('vm_id', vm.vmId)
    const response = await fetch(url, {
      headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + vm.vmToken },
      redirect: 'manual',
      signal: controller.signal,
    })
    socket = (response as Response & { webSocket?: typeof socket }).webSocket
    if (response.status !== 101 || !socket) {
      await response.body?.cancel()
      throw new Error('Muse Link upgrade failed')
    }
    socket.accept()
    return await run(socket, controller.signal)
  } finally {
    clearTimeout(timer)
    controller.abort()
    try {
      if (socket && socket.readyState < 2) socket.close(1000)
    } catch {
      // The peer may have closed while this Worker was finishing the receipt.
    }
  }
}

export async function sendSideChat(
  vm: Vm,
  nodeId: string,
  sessionId: string,
  message: string,
): Promise<Outcome> {
  if (!nodeId || !sideChatId.test(sessionId)) return 'not_sent'
  try {
    return await withLink(vm, 75_000, (socket, signal) =>
      sendOverLink(socket, nodeId, sessionId, message, signal),
    )
  } catch {
    return 'not_sent'
  }
}

export function sideChatExists(vm: Vm, sessionId: string): Promise<boolean> {
  return withLink(vm, 15_000, async (socket, signal) => {
    const { write, read } = await openChannel(socket, signal)
    await write(subscribeRequest(1, sessionId))
    const frame = await read()
    if (frame.stream !== 1 || frame.reset) throw new Error('Invalid side chat lookup response')
    return chatExists(frame.status)
  })
}

export type AskResult = {
  outcome: Outcome
  /** Reply text collected from the subscription; empty when none arrived. */
  reply: string
  /** True when the turn reached a settled state before the wait ended. */
  complete: boolean
  /** Subscription event names seen, for diagnostics. Names only, never bodies. */
  eventTypes: Record<string, number>
}

const subscribeStream = 2
const askPostStream = 3

/**
 * Post one message to a dedicated side chat and wait on the subscription for
 * Muse's reply text. The subscription opens before the post so no reply event
 * is missed; events arriving before the acknowledgement are held by the
 * tracker and bound once the ack names the user message.
 */
export async function askOverLink(
  socket: WebSocket,
  nodeId: string,
  sessionId: string,
  message: string,
  signal: AbortSignal,
): Promise<AskResult> {
  const tracker = new TurnTracker(sessionId)
  const result = (outcome: Outcome): AskResult => ({
    outcome,
    reply: tracker.replyText(),
    complete: tracker.complete(),
    eventTypes: tracker.eventTypes,
  })
  let posted = false
  try {
    const { write, read } = await openChannel(socket, signal)
    const registration = crypto.randomUUID()
    await write(requestEnvelope(controlStream, '/link-control', []))
    await write(
      bodyEnvelope(
        controlStream,
        controlMessage({
          type: 'req',
          id: registration,
          method: 'link.register',
          params: {
            node_id: nodeId,
            display_name: 'MuseKnock',
            platform: 'linux',
            version: '0.1.0',
            device_family: 'gadget',
            model_id: 'museknock',
            metadata: { model_name: 'MuseKnock' },
            is_wakeup_supported: false,
            commands_v2: {},
          },
        }),
      ),
    )

    const messages = new ControlMessages()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let registered = false
    let subscribeStatus: number | undefined
    let subscribeBuffer = ''
    let postStatus: number | undefined
    let acknowledgement = ''
    let ackDone = false

    const post = async () => {
      const headers: [string, string][] = [
        ['Content-Type', 'application/json'],
        ['x-request-id', crypto.randomUUID()],
        ['x-app-id', 'musegadget'],
      ]
      const body = new TextEncoder().encode(
        JSON.stringify({
          message,
          output_modality: 'text',
          device_id: nodeId,
          session_id: sessionId,
        }),
      )
      if (body.length <= 64 * 1024) {
        await write(requestEnvelope(askPostStream, '/chat/stream', headers, body))
      } else {
        await write(requestEnvelope(askPostStream, '/chat/stream', headers))
        for (let start = 0; start < body.length; start += 16 * 1024) {
          const end = Math.min(start + 16 * 1024, body.length)
          await write(bodyEnvelope(askPostStream, body.subarray(start, end), end === body.length))
        }
      }
      // The socket now has the complete request. Retrying could post twice.
      posted = true
    }

    // Wrap reads so a pending read never rejects unhandled after we return.
    const nextRead = () =>
      read().then(
        (frame) => ({ frame }),
        (error: unknown) => ({ error }),
      )
    let pending = nextRead()
    while (true) {
      if (ackDone && (tracker.complete() || tracker.replySettled())) return result('sent')
      // Wake periodically so the quiet-period completion rule can fire even
      // when no further frames arrive.
      const settled = await Promise.race([
        pending,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
      ])
      if (settled === null) continue
      if ('error' in settled) throw settled.error
      const frame = settled.frame
      pending = nextRead()
      if (frame.reset) {
        if (frame.stream === subscribeStream && ackDone) return result('sent')
        throw new Error('Muse reset an active Link stream')
      }
      if (frame.stream === controlStream) {
        if (
          frame.ended ||
          (frame.status !== undefined && (frame.status < 200 || frame.status >= 300))
        ) {
          throw new Error('Muse closed the control stream')
        }
        for (const reply of messages.push(frame.body)) {
          if (reply.event === 'link.unpaired' || reply.event === 'node.unpaired')
            throw new Error('Device unpaired')
          if (registered || reply.id !== registration || reply.method !== undefined) continue
          if (reply.error || reply.ok === false)
            throw new Error('Muse rejected gadget registration')
          registered = true
          await write(subscribeRequest(subscribeStream, sessionId))
        }
      } else if (frame.stream === subscribeStream) {
        if (frame.status !== undefined && subscribeStatus === undefined) {
          subscribeStatus = frame.status
          if (!chatExists(subscribeStatus)) return result('side_chat_missing')
          await post()
        }
        if (frame.body.length) {
          subscribeBuffer += decoder.decode(frame.body, { stream: !frame.ended })
          let newline = subscribeBuffer.indexOf('\n')
          while (newline >= 0) {
            const line = subscribeBuffer.slice(0, newline).trim()
            subscribeBuffer = subscribeBuffer.slice(newline + 1)
            if (line) {
              try {
                tracker.feed(JSON.parse(line))
              } catch (error) {
                if (error instanceof SyntaxError) continue
                throw error
              }
            }
            newline = subscribeBuffer.indexOf('\n')
          }
          if (subscribeBuffer.length > 256 * 1024)
            throw new Error('Muse chat event exceeds 256 KiB')
        }
        if (frame.ended) {
          if (subscribeBuffer.trim()) {
            try {
              tracker.feed(JSON.parse(subscribeBuffer.trim()))
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error
            }
          }
          return result(ackDone ? 'sent' : posted ? 'unknown' : 'not_sent')
        }
      } else if (frame.stream === askPostStream) {
        if (frame.status !== undefined) {
          if (postStatus !== undefined || frame.status < 100 || frame.status > 599)
            throw new Error('Invalid Muse response status')
          if (frame.status === 429) return result('not_sent')
          postStatus = frame.status
        }
        acknowledgement += decoder.decode(frame.body, { stream: !frame.ended })
        if (acknowledgement.length > 1024 * 1024)
          throw new Error('Invalid Muse response body')
        if (frame.ended) {
          if (postStatus === undefined || postStatus < 200 || postStatus >= 300)
            return result('unknown')
          tracker.acknowledge(JSON.parse(acknowledgement))
          ackDone = true
        }
      }
    }
  } catch {
    return result(posted ? 'unknown' : 'not_sent')
  }
}

export async function askSideChat(
  vm: Vm,
  nodeId: string,
  sessionId: string,
  message: string,
  timeoutMs = 110_000,
): Promise<AskResult> {
  if (!nodeId || !sideChatId.test(sessionId))
    return { outcome: 'not_sent', reply: '', complete: false, eventTypes: {} }
  try {
    return await withLink(vm, timeoutMs, (socket, signal) =>
      askOverLink(socket, nodeId, sessionId, message, signal),
    )
  } catch {
    return { outcome: 'not_sent', reply: '', complete: false, eventTypes: {} }
  }
}
