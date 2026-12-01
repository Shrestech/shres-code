/**
 * A hidden Electron renderer throttles timers to about one per second, and a
 * visible one clamps nested timers to about 4ms. Fetch-stream ingestion must
 * not pace itself on setTimeout: a hidden document keeps parsing, and a
 * visible document yields on a time budget through a non-timer macrotask.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostFrame, MuxFrame, RpcRequest } from '../src/client/api.ts'
import { WebApiClient } from '../src/client/web-api-client.ts'

/** Ten of the old 32-line slices, enough to stall the line-count yield. */
const THROTTLE_LINE_COUNT = 320

/** Chromium's background timer floor, used only to convert a wait into a rate. */
const BACKGROUND_TIMER_MS = 1_000

/** Lines in the wall-clock harness. Two host queue caps, so a 1s timer would not finish the test. */
const MEASURED_LINE_COUNT = 8_192

class ProbeClient extends WebApiClient {
  mux(signal: AbortSignal): AsyncIterable<RpcRequest<MuxFrame>> {
    return this.openMux({}, signal)
  }

  hostDownlink(signal: AbortSignal): AsyncIterable<RpcRequest<HostFrame>> {
    return this.openHost({}, signal)
  }
}

function muxLine(index: number): string {
  return JSON.stringify({
    type: 'server-request',
    rpcId: `r${String(index)}`,
    method: 'events.mux',
    payload: { type: 'session/subscribed', sessionId: 's1', lastSeq: index },
  })
}

function hostLine(index: number): string {
  return JSON.stringify({
    type: 'server-request',
    rpcId: `h${String(index)}`,
    method: 'events.host',
    payload: { type: 'host/remote-event', event: 'commands/change', args: [index] },
  })
}

function ndjsonStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function muxBody(count: number): ReadableStream<Uint8Array> {
  return ndjsonStream(`${Array.from({ length: count }, (_, index) => muxLine(index)).join('\n')}\n`)
}

/** One macrotask that a timer cannot delay. The stall detector for a hung setTimeout. */
function macrotask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => { resolve() }
    channel.port2.postMessage(null)
  })
}

function installClock(stepMs: number): () => void {
  let ticks = 0
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => {
    ticks += 1
    return ticks * stepMs
  })
  return () => { spy.mockRestore() }
}

async function collectMux(
  count: number,
  scheduling?: { sliceBudgetMs?: number },
): Promise<RpcRequest<MuxFrame>[]> {
  const client = new ProbeClient(
    { fetch: async () => new Response(muxBody(count), { status: 200 }) },
    undefined,
    scheduling,
  )
  const frames: RpcRequest<MuxFrame>[] = []
  for await (const envelope of client.mux(new AbortController().signal)) frames.push(envelope)
  return frames
}

describe('fetch-stream yield', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('ingests a hidden document without waiting on setTimeout', async () => {
    const timerDelays: number[] = []
    const realSetTimeout = globalThis.setTimeout
    vi.stubGlobal('document', { hidden: true })
    vi.stubGlobal('scheduler', {
      yield: () => { throw new Error('hidden document must not yield for paint') },
    })
    vi.stubGlobal('setTimeout', (handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      timerDelays.push(delay ?? 0)
      return realSetTimeout(handler, delay, ...args)
    })
    const client = new ProbeClient({
      fetch: async () => new Response(muxBody(THROTTLE_LINE_COUNT), { status: 200 }),
    })
    const iterator = client.mux(new AbortController().signal)[Symbol.asyncIterator]()
    let frames = 0
    let stalled = false
    while (frames < THROTTLE_LINE_COUNT) {
      const pending = iterator.next()
      const winner = await Promise.race([
        pending.then(result => ({ kind: 'next' as const, result })),
        macrotask().then(() => ({ kind: 'stall' as const })),
      ])
      if (winner.kind === 'stall') {
        stalled = true
        break
      }
      if (winner.result.done === true) break
      frames += 1
    }
    const waits = timerDelays.length
    const virtualMs = waits * BACKGROUND_TIMER_MS
    const virtualLinesPerSec = virtualMs === 0 ? Number.POSITIVE_INFINITY : (frames / virtualMs) * 1_000
    expect({ frames, stalled, waits, virtualLinesPerSec }).toEqual({
      frames: THROTTLE_LINE_COUNT,
      stalled: false,
      waits: 0,
      virtualLinesPerSec: Number.POSITIVE_INFINITY,
    })
  })

  it('yields a visible document on the default budget through scheduler.yield', async () => {
    const yields: string[] = []
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {
      yield: () => {
        yields.push('yield')
        return Promise.resolve()
      },
      postTask: () => { throw new Error('scheduler.yield is preferred over postTask') },
    })
    const restoreClock = installClock(5)
    try {
      const frames = await collectMux(4)
      expect(frames.map(frame => frame.rpcId)).toEqual(['r0', 'r1', 'r2', 'r3'])
      expect(yields).toEqual(['yield', 'yield'])
    } finally {
      restoreClock()
    }
  })

  it('honors an explicit slice budget shorter than the old 32-line slice', async () => {
    const yields: number[] = []
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {
      yield: () => {
        yields.push(1)
        return Promise.resolve()
      },
    })
    const restoreClock = installClock(10)
    try {
      const frames = await collectMux(3, { sliceBudgetMs: 1 })
      expect(frames).toHaveLength(3)
      expect(yields.length).toBeGreaterThanOrEqual(3)
    } finally {
      restoreClock()
    }
  })

  it('falls back to scheduler.postTask when scheduler.yield is absent', async () => {
    const priorities: string[] = []
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {
      postTask: (callback: () => void, options?: { priority?: string }) => {
        priorities.push(options?.priority ?? '')
        callback()
        return Promise.resolve()
      },
    })
    const restoreClock = installClock(5)
    try {
      expect(await collectMux(4)).toHaveLength(4)
      expect(priorities).toEqual(['user-visible', 'user-visible'])
    } finally {
      restoreClock()
    }
  })

  it('falls back to MessageChannel when the scheduler has neither yield nor postTask', async () => {
    let channels = 0
    const RealChannel = globalThis.MessageChannel
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {})
    vi.stubGlobal('MessageChannel', class extends RealChannel {
      constructor() {
        super()
        channels += 1
      }
    })
    const restoreClock = installClock(5)
    try {
      expect(await collectMux(4)).toHaveLength(4)
      expect(channels).toBe(2)
    } finally {
      restoreClock()
    }
  })

  it('uses MessageChannel when scheduler itself is absent', async () => {
    let channels = 0
    const RealChannel = globalThis.MessageChannel
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', undefined)
    vi.stubGlobal('MessageChannel', class extends RealChannel {
      constructor() {
        super()
        channels += 1
      }
    })
    const restoreClock = installClock(5)
    try {
      expect(await collectMux(2)).toHaveLength(2)
      expect(channels).toBe(1)
    } finally {
      restoreClock()
    }
  })

  it('rejects a non-positive slice budget at construction', () => {
    expect(() => new WebApiClient({}, undefined, { sliceBudgetMs: 0 })).toThrow(/sliceBudgetMs/)
    expect(() => new WebApiClient({}, undefined, { sliceBudgetMs: Number.NaN })).toThrow(/sliceBudgetMs/)
    expect(() => new WebApiClient({}, undefined, { sliceBudgetMs: Number.POSITIVE_INFINITY }))
      .toThrow(/sliceBudgetMs/)
  })

  it('reads a host fetch stream and drops a blank line, a split line, and a malformed line', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const encoder = new TextEncoder()
    const chunks = [
      hostLine(0),
      `\n\nnot-json\n${hostLine(1).slice(0, 8)}`,
      `${hostLine(1).slice(8)}\n`,
    ]
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    })
    const client = new ProbeClient({ fetch: async () => new Response(body, { status: 200 }) })
    const frames: RpcRequest<HostFrame>[] = []
    for await (const envelope of client.hostDownlink(new AbortController().signal)) frames.push(envelope)
    expect(frames.map(frame => frame.rpcId)).toEqual(['h0', 'h1'])
    expect(errors).toHaveBeenCalledTimes(1)
  })

  it('fails a non-OK downlink and a body-less response before reading', async () => {
    const denied = new ProbeClient({
      fetch: async () => new Response('nope', { status: 503 }),
    })
    await expect(denied.mux(new AbortController().signal)[Symbol.asyncIterator]().next())
      .rejects.toThrow('transport failure for event stream /api/events.mux: HTTP 503')
    const empty = new ProbeClient({
      fetch: async () => ({ ok: true, status: 200, body: null }) as Response,
    })
    await expect(empty.mux(new AbortController().signal)[Symbol.asyncIterator]().next())
      .rejects.toThrow('transport failure for event stream /api/events.mux: HTTP 200')
  })

  it('omits an already-aborted signal from the fetch and still reads the body', async () => {
    const abort = new AbortController()
    abort.abort()
    let init: RequestInit | undefined
    const client = new ProbeClient({
      fetch: async (_input, next) => {
        init = next
        return new Response(muxBody(1), { status: 200 })
      },
    })
    const frames: RpcRequest<MuxFrame>[] = []
    for await (const envelope of client.mux(abort.signal)) frames.push(envelope)
    expect(init?.signal).toBeUndefined()
    expect(frames).toHaveLength(1)
  })

  it('cancels the reader when the signal aborts and swallows a cancel rejection', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`${muxLine(0)}\n`))
      },
      cancel() {
        throw new Error('cancel failed')
      },
    })
    const client = new ProbeClient({ fetch: async () => new Response(body, { status: 200 }) })
    const abort = new AbortController()
    const iterator = client.mux(abort.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { rpcId: 'r0' } })
    abort.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
  })

  it('measures hidden ingestion against a timer that never fires', async () => {
    const timerDelays: number[] = []
    vi.stubGlobal('document', { hidden: true })
    vi.stubGlobal('setTimeout', (handler: TimerHandler, delay?: number) => {
      timerDelays.push(delay ?? 0)
      return 0
    })
    const started = performance.now()
    const frames = await collectMux(MEASURED_LINE_COUNT)
    const elapsedMs = performance.now() - started
    const linesPerSec = elapsedMs === 0 ? Number.POSITIVE_INFINITY : (frames.length / elapsedMs) * 1_000
    console.log(`hidden-ndjson lines=${String(frames.length)} ms=${elapsedMs.toFixed(2)} lines/s=${linesPerSec.toFixed(0)} timerWaits=${String(timerDelays.length)}`)
    expect(frames).toHaveLength(MEASURED_LINE_COUNT)
    expect(timerDelays).toEqual([])
    expect(linesPerSec).toBeGreaterThan(32)
  })

  it('measures visible ingestion when paint yields are MessageChannel macrotasks', async () => {
    let channels = 0
    const RealChannel = globalThis.MessageChannel
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', undefined)
    vi.stubGlobal('MessageChannel', class extends RealChannel {
      constructor() {
        super()
        channels += 1
      }
    })
    const started = performance.now()
    const frames = await collectMux(MEASURED_LINE_COUNT)
    const elapsedMs = performance.now() - started
    const linesPerSec = elapsedMs === 0 ? Number.POSITIVE_INFINITY : (frames.length / elapsedMs) * 1_000
    console.log(`visible-ndjson lines=${String(frames.length)} ms=${elapsedMs.toFixed(2)} lines/s=${linesPerSec.toFixed(0)} paintYields=${String(channels)}`)
    expect(frames).toHaveLength(MEASURED_LINE_COUNT)
  })
})
