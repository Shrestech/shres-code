/**
 * Fetch-stream ingestion returns to the event loop on elapsed time.
 * The clock advances once per delivered frame, so a yield tracks simulated
 * work. A hidden document yields through MessageChannel. A visible document
 * yields through the paint-task sources. Neither path waits on a timer.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MuxFrame, RpcRequest } from '../src/client/api.ts'
import { WebApiClient } from '../src/client/web-api-client.ts'

/** Matches `STREAM_SLICE_BUDGET_MS` in the reader. */
const SLICE_BUDGET_MS = 8

/** One frame of simulated work. Shorter than the budget, so one frame does not yield. */
const MS_PER_FRAME = 5

class ProbeClient extends WebApiClient {
  mux(signal: AbortSignal): AsyncIterable<RpcRequest<MuxFrame>> {
    return this.openMux({}, signal)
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

function muxBody(count: number): ReadableStream<Uint8Array> {
  const text = `${Array.from({ length: count }, (_, index) => muxLine(index)).join('\n')}\n`
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

/** Each line is its own already-queued chunk, so `reader.read()` can resolve as a microtask. */
function queuedMuxChunks(count: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < count; index += 1) {
        controller.enqueue(encoder.encode(`${muxLine(index)}\n`))
      }
      controller.close()
    },
  })
}

function installFrameClock(): { elapsed(): number; advance(): void } {
  let ms = 0
  vi.spyOn(performance, 'now').mockImplementation(() => ms)
  return {
    elapsed: () => ms,
    advance: () => { ms += MS_PER_FRAME },
  }
}

function recordTimerDelays(): number[] {
  const delays: number[] = []
  const realSetTimeout = globalThis.setTimeout
  vi.stubGlobal('setTimeout', (handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    delays.push(delay ?? 0)
    return realSetTimeout(handler, delay, ...args)
  })
  return delays
}

function countMessageChannels(marks: number[], elapsed: () => number): void {
  const RealChannel = globalThis.MessageChannel
  vi.stubGlobal('MessageChannel', class extends RealChannel {
    constructor() {
      super()
      marks.push(elapsed())
    }
  })
}

/**
 * Each yield lands in `[budget, budget + one frame)`, and the tail after the
 * last yield stays inside the budget. One frame of overshoot is the check cadence.
 */
function expectSliceMarks(marks: readonly number[], elapsed: number): void {
  let previous = 0
  for (const mark of marks) {
    const gap = mark - previous
    expect(gap).toBeGreaterThanOrEqual(SLICE_BUDGET_MS)
    expect(gap).toBeLessThan(SLICE_BUDGET_MS + MS_PER_FRAME)
    previous = mark
  }
  expect(elapsed - previous).toBeLessThan(SLICE_BUDGET_MS)
}

async function collectFrames(
  count: number,
  clock: { advance(): void },
  body?: ReadableStream<Uint8Array>,
): Promise<RpcRequest<MuxFrame>[]> {
  const client = new ProbeClient({
    fetch: async () => new Response(body ?? muxBody(count), { status: 200 }),
  })
  const frames: RpcRequest<MuxFrame>[] = []
  for await (const envelope of client.mux(new AbortController().signal)) {
    frames.push(envelope)
    clock.advance()
  }
  return frames
}

describe('fetch-stream yield', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('yields a hidden backlog through MessageChannel once the budget elapses', async () => {
    const marks: number[] = []
    const clock = installFrameClock()
    const delays = recordTimerDelays()
    vi.stubGlobal('document', { hidden: true })
    vi.stubGlobal('scheduler', {
      yield: () => { throw new Error('hidden document must not use scheduler.yield') },
      postTask: () => { throw new Error('hidden document must not use scheduler.postTask') },
    })
    countMessageChannels(marks, () => clock.elapsed())
    const frames = await collectFrames(4, clock)
    expect(frames.map(frame => frame.rpcId)).toEqual(['r0', 'r1', 'r2', 'r3'])
    expect(delays).toEqual([])
    expect(marks.length).toBeGreaterThan(0)
    expectSliceMarks(marks, clock.elapsed())
  })

  it('yields a visible document through scheduler.yield once the budget elapses', async () => {
    const marks: number[] = []
    const clock = installFrameClock()
    const delays = recordTimerDelays()
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {
      yield: () => {
        marks.push(clock.elapsed())
        return Promise.resolve()
      },
      postTask: () => { throw new Error('scheduler.yield is preferred over postTask') },
    })
    const RealChannel = globalThis.MessageChannel
    vi.stubGlobal('MessageChannel', class extends RealChannel {
      constructor() {
        super()
        throw new Error('scheduler.yield is preferred over MessageChannel')
      }
    })
    const frames = await collectFrames(4, clock)
    expect(frames).toHaveLength(4)
    expect(delays).toEqual([])
    expect(marks.length).toBeGreaterThan(0)
    expectSliceMarks(marks, clock.elapsed())
  })

  it('does not yield a visible document before the budget elapses', async () => {
    const marks: number[] = []
    const clock = installFrameClock()
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {
      yield: () => {
        marks.push(clock.elapsed())
        return Promise.resolve()
      },
    })
    const frames = await collectFrames(1, clock)
    expect(frames).toHaveLength(1)
    expect(marks).toEqual([])
    expectSliceMarks(marks, clock.elapsed())
  })

  it('uses scheduler.postTask at user-visible when scheduler.yield is absent', async () => {
    const marks: number[] = []
    const priorities: string[] = []
    const clock = installFrameClock()
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {
      postTask: (callback: () => void, options?: { priority?: string }) => {
        marks.push(clock.elapsed())
        priorities.push(options?.priority ?? '')
        callback()
        return Promise.resolve()
      },
    })
    expect(await collectFrames(4, clock)).toHaveLength(4)
    expect(priorities.length).toBeGreaterThan(0)
    expect(priorities.every(priority => priority === 'user-visible')).toBe(true)
    expectSliceMarks(marks, clock.elapsed())
  })

  it('uses MessageChannel when the scheduler has neither yield nor postTask', async () => {
    const marks: number[] = []
    const clock = installFrameClock()
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {})
    countMessageChannels(marks, () => clock.elapsed())
    expect(await collectFrames(4, clock)).toHaveLength(4)
    expect(marks.length).toBeGreaterThan(0)
    expectSliceMarks(marks, clock.elapsed())
  })

  it('uses MessageChannel when scheduler is absent', async () => {
    const marks: number[] = []
    const clock = installFrameClock()
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', undefined)
    countMessageChannels(marks, () => clock.elapsed())
    expect(await collectFrames(2, clock)).toHaveLength(2)
    expect(marks.length).toBeGreaterThan(0)
    expectSliceMarks(marks, clock.elapsed())
  })

  it('yields for paint across queued chunks that together exceed the budget', async () => {
    const marks: number[] = []
    const clock = installFrameClock()
    vi.stubGlobal('document', { hidden: false })
    vi.stubGlobal('scheduler', {
      yield: () => {
        marks.push(clock.elapsed())
        return Promise.resolve()
      },
    })
    const count = 3
    const frames = await collectFrames(count, clock, queuedMuxChunks(count))
    expect(frames.map(frame => frame.rpcId)).toEqual(['r0', 'r1', 'r2'])
    expect(marks.length).toBeGreaterThan(0)
    expectSliceMarks(marks, clock.elapsed())
  })
})
