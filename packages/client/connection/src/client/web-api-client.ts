/** Browser API carrier: HTTP upstream plus one WebSocket per downstream event stream. */

import type { ApiProxy, HostFrame, MuxFrame, RpcRequest } from './api.ts'
import { AbstractApiClient } from './api.ts'
import { hostFrameSchema, muxFrameSchema } from '@shres-code/shres-code-host-apiproxy/api/events.schema'
import { serverRequestSchemaWith } from '@shres-code/shres-code-host-apiproxy/api/rpc.schema'
import type { PayloadParser, ServerRequestWith } from '@shres-code/shres-code-host-apiproxy/api/rpc.schema'
import { HOST_EVENTS_PATH, MUX_EVENTS_PATH } from '../api-path.ts'
import type { ClientTransportHooks, TransportFetch } from './transport.ts'

type SocketItem<F> = { kind: 'frame'; envelope: RpcRequest<F> } | { kind: 'end' }

/**
 * Elapsed milliseconds before a fetch-stream reader returns to the event loop.
 * Counts time the consumer spends while the generator is suspended at `yield`.
 * A scheduling heuristic, not a deployment setting.
 */
const STREAM_SLICE_BUDGET_MS = 8

interface PaintScheduler {
  yield?: () => Promise<void>
  postTask?: (
    callback: () => void,
    options?: { priority?: 'user-blocking' | 'user-visible' | 'background' },
  ) => Promise<void>
}

/** True when the page is in the background. Node and non-DOM callers are visible. */
function documentIsHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

/**
 * Return to the event loop on a MessageChannel macrotask. Chromium does not
 * apply the background timer floor to this task.
 */
function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      channel.port2.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

/**
 * Paint yield for a visible document: `scheduler.yield`, then `postTask` at
 * `user-visible`, then a MessageChannel macrotask.
 */
function yieldForPaint(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: PaintScheduler }).scheduler
  if (scheduler !== undefined && typeof scheduler.yield === 'function') return scheduler.yield()
  if (scheduler !== undefined && typeof scheduler.postTask === 'function') {
    return scheduler.postTask(() => {}, { priority: 'user-visible' })
  }
  return yieldMacrotask()
}

/**
 * Browser platform subclass: unary/respond use fetch; mux/host use downlink-only
 * WebSockets. A shell transport routes every fetch through its carrier and, when
 * present at all, replaces the WebSocket downlinks with newline-delimited
 * streaming response bodies on the same paths. The reader returns to the event
 * loop after `STREAM_SLICE_BUDGET_MS` of elapsed time. A visible document
 * yields for paint. A hidden document yields through a MessageChannel macrotask
 * so a queued backlog cannot hold the renderer task queue.
 */
export class WebApiClient extends AbstractApiClient {
  private readonly fetchCarrier: TransportFetch
  private readonly streamCarrier: TransportFetch | undefined

  constructor(hooks: ClientTransportHooks = {}, timeoutMs?: number) {
    super(timeoutMs)
    this.fetchCarrier = hooks.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.streamCarrier = hooks.fetch
  }

  protected doFetch(input: URL, init?: RequestInit): Promise<Response> {
    return this.fetchCarrier(input, init)
  }

  protected override openMux(
    _payload: Parameters<ApiProxy['events']['mux']>[0]['payload'],
    signal: AbortSignal,
    onOpen?: () => void,
  ): AsyncIterable<RpcRequest<MuxFrame>> {
    return this.streamCarrier !== undefined
      ? this.readFetchStream(this.streamCarrier, MUX_EVENTS_PATH, signal, muxFrameSchema, onOpen)
      : this.readWebSocket(MUX_EVENTS_PATH, signal, muxFrameSchema, onOpen)
  }

  protected override openHost(
    _payload: Parameters<ApiProxy['events']['host']>[0]['payload'],
    signal: AbortSignal,
    onOpen?: () => void,
  ): AsyncIterable<RpcRequest<HostFrame>> {
    return this.streamCarrier !== undefined
      ? this.readFetchStream(this.streamCarrier, HOST_EVENTS_PATH, signal, hostFrameSchema, onOpen)
      : this.readWebSocket(HOST_EVENTS_PATH, signal, hostFrameSchema, onOpen)
  }

  /**
   * Read one downlink as a newline-delimited streaming response body: each line
   * is a `ServerRequest` envelope carrying one frame. Body end is stream loss,
   * exactly like a WebSocket close. Malformed lines are dropped. The slice
   * clock spans queued chunks and resets only after a yield. A visible document
   * yields for paint; a hidden document yields through a MessageChannel macrotask.
   */
  private async *readFetchStream<F extends MuxFrame | HostFrame>(
    carrier: TransportFetch,
    path: string,
    signal: AbortSignal,
    frameSchema: PayloadParser<F>,
    onOpen?: () => void,
  ): AsyncGenerator<RpcRequest<F>> {
    const envelopeSchema = serverRequestSchemaWith(frameSchema)
    const response = await carrier(new URL(path, this.resolveBase()), {
      method: 'POST',
      headers: { accept: 'application/x-ndjson' },
      ...signal.aborted ? {} : { signal },
    })
    if (!response.ok || response.body === null) {
      throw new Error(`transport failure for event stream ${path}: HTTP ${response.status}`)
    }
    onOpen?.()
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const abort = (): void => { void reader.cancel().catch(() => {}) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      let sliceStart = performance.now()
      while (true) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        let start = 0
        let newline = buffer.indexOf('\n', start)
        while (newline >= 0) {
          const line = buffer.slice(start, newline)
          start = newline + 1
          newline = buffer.indexOf('\n', start)
          if (line === '') continue
          let full: ServerRequestWith<F>
          try {
            full = envelopeSchema.parse(JSON.parse(line))
          } catch (error) {
            console.error(`[client-connection] dropping malformed stream frame on ${path}:`, error)
            sliceStart = await this.yieldSlice(sliceStart)
            continue
          }
          this.onEnvelope(full)
          yield { rpcId: full.rpcId, payload: full.payload }
          sliceStart = await this.yieldSlice(sliceStart)
        }
        buffer = start === 0 ? buffer : buffer.slice(start)
      }
    } finally {
      signal.removeEventListener('abort', abort)
      abort()
    }
  }

  /**
   * Return to the event loop once the slice budget has elapsed. The budget
   * includes time spent suspended at `yield`. A hidden document uses a
   * MessageChannel macrotask; a visible document uses a paint yield. The
   * clock resets only after a yield.
   * @param sliceStart - `performance.now()` when this slice began.
   * @returns the start of the next slice, or `sliceStart` when the budget remains.
   */
  private async yieldSlice(sliceStart: number): Promise<number> {
    if (performance.now() - sliceStart < STREAM_SLICE_BUDGET_MS) return sliceStart
    if (documentIsHidden()) await yieldMacrotask()
    else await yieldForPaint()
    return performance.now()
  }

  private async *readWebSocket<F extends MuxFrame | HostFrame>(
    path: string,
    signal: AbortSignal,
    frameSchema: PayloadParser<F>,
    onOpen?: () => void,
  ): AsyncGenerator<RpcRequest<F>> {
    const envelopeSchema = serverRequestSchemaWith(frameSchema)
    const url = new URL(path, this.resolveBase())
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url)
    const inbox: SocketItem<F>[] = []
    let wake: (() => void) | undefined
    const enqueue = (item: SocketItem<F>): void => {
      inbox.push(item)
      wake?.()
      wake = undefined
    }
    const handleOpen = (): void => { onOpen?.() }
    const handleMessage = (event: MessageEvent): void => {
      let full: ServerRequestWith<F>
      try {
        if (typeof event.data !== 'string') throw new Error('binary WebSocket frame')
        full = envelopeSchema.parse(JSON.parse(event.data))
      } catch (error) {
        console.error(`[client-connection] dropping malformed WebSocket frame on ${path}:`, error)
        return
      }
      this.onEnvelope(full)
      enqueue({ kind: 'frame', envelope: { rpcId: full.rpcId, payload: full.payload } })
    }
    const handleClose = (): void => { enqueue({ kind: 'end' }) }
    const handleAbort = (): void => {
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close()
    }
    socket.addEventListener('open', handleOpen)
    socket.addEventListener('message', handleMessage)
    socket.addEventListener('close', handleClose, { once: true })
    signal.addEventListener('abort', handleAbort, { once: true })
    if (signal.aborted) handleAbort()
    try {
      while (true) {
        while (inbox.length > 0) {
          const item = inbox.shift() as SocketItem<F>
          if (item.kind === 'end') return
          yield item.envelope
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', handleAbort)
      socket.removeEventListener('open', handleOpen)
      socket.removeEventListener('message', handleMessage)
      socket.removeEventListener('close', handleClose)
      handleAbort()
    }
  }
}
