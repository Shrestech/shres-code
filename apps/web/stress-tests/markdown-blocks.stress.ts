// @vitest-environment jsdom
/**
 * Opt-in render-cost reproduction for heavy markdown blocks: one oversized
 * fence at settle, one large-but-highlightable fence, a reply whose fences all
 * settle at once, and one growing open fence across a streaming sequence. Each
 * scenario measures the synchronous commit that blocks the main thread (the
 * long task) plus the time until highlighting reaches its steady state, so
 * before/after numbers come from one harness. It lives in the stress lane
 * because these are timing measurements, not behavior assertions.
 *
 * Run it with `pnpm exec vitest run --config vitest.web-stress.config.ts
 * apps/web/stress-tests/markdown-blocks.stress.ts` from the repository root.
 */
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { MarkdownText } from '@shres-code/shres-code-client-ui-primitives'

/** Backtick, so the fence literals below stay readable. */
const BT = String.fromCharCode(96).repeat(3)
/** Lines in the oversized single fence. */
const STORM_LINES = 20_000
/** Lines in the large fence that is still within CodeBlock's highlight cap. */
const LARGE_FENCE_LINES = 600
/** Fences in the many-fences settle. */
const FENCE_COUNT = 50
/** Lines per fence in the many-fences settle. */
const LINES_PER_FENCE = 30
/** Characters per streaming chunk for the growing-tail scenario. */
const STREAM_CHUNK_CHARS = 128
/** Lines in the streamed fence. */
const STREAM_LINES = 2_000
/** Milliseconds allowed for highlighting to reach its steady state. */
const SETTLE_QUIESCE_MS = 30_000

/** One settle scenario's measurements. */
interface SettleReport {
  /** Synchronous commit duration of the settle render, in milliseconds. */
  commitMs: number
  /** Time from commit to every fence highlighted (or the quiesce timeout), in milliseconds. */
  toHighlightedMs: number
  /** Highlighted fence count once quiescent. */
  highlightedFences: number
  /** Fence markers the source contains (open plus close). */
  fenceMarkers: number
  /** Rendered source characters. */
  chars: number
}

/**
 * Build one TypeScript fence body.
 * @param count - the number of code lines.
 * @returns the lines joined by newlines.
 */
function fenceBody(count: number): string {
  const rows: string[] = []
  for (let index = 0; index < count; index++) rows.push('const value' + String(index) + ': number = ' + String(index))
  return rows.join('\n')
}

/**
 * A reply that is a paragraph plus exactly one fenced block.
 * @param count - the number of code lines.
 * @returns the markdown source.
 */
function oneFenceSource(count: number): string {
  return 'Here is the program.\n\n' + BT + 'ts\n' + fenceBody(count) + '\n' + BT + '\n'
}

/**
 * A reply whose fences all reach the settle commit together.
 * @returns the markdown source.
 */
function manyFencesSource(): string {
  const parts: string[] = []
  for (let index = 0; index < FENCE_COUNT; index++) {
    parts.push('## Section ' + String(index) + '\n\n' + BT + 'ts\n' + fenceBody(LINES_PER_FENCE) + '\n' + BT + '\n')
  }
  return parts.join('\n')
}

/**
 * Mount a message body into a fresh jsdom container.
 * @returns the React root and its container.
 */
function mount(): { root: Root; container: HTMLElement } {
  const container = document.createElement('div')
  document.body.append(container)
  return { root: createRoot(container), container }
}

/**
 * Wait until a condition holds.
 * @param predicate - the condition.
 * @param timeoutMs - the longest to wait, in milliseconds.
 * @returns whether the condition held.
 */
async function until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const started = performance.now()
  while (performance.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return predicate()
}

/**
 * Commit one settle render and report its cost.
 * @param text - the markdown source to settle.
 * @param expectedFences - how many highlighted fences the steady state holds.
 * @returns the measurements.
 */
async function measureSettle(text: string, expectedFences: number): Promise<SettleReport> {
  const { root, container } = mount()
  const started = performance.now()
  flushSync(() => {
    root.render(createElement(MarkdownText, { text }))
  })
  const commitMs = performance.now() - started
  if (expectedFences > 0) {
    const quiesced = await until(
      () => container.querySelectorAll('pre.shiki').length >= expectedFences,
      SETTLE_QUIESCE_MS,
    )
    expect(quiesced, 'highlighting never reached its steady state').toBe(true)
  }
  const toHighlightedMs = performance.now() - started
  const report: SettleReport = {
    commitMs: Math.round(commitMs * 10) / 10,
    toHighlightedMs: Math.round(toHighlightedMs * 10) / 10,
    highlightedFences: container.querySelectorAll('pre.shiki').length,
    fenceMarkers: text.split(BT).length - 1,
    chars: text.length,
  }
  root.unmount()
  container.remove()
  return report
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('heavy markdown blocks', () => {
  it('settles one 20k-line fenced code block', async () => {
    const report = await measureSettle(oneFenceSource(STORM_LINES), 0)
    process.stdout.write('markdown-blocks storm: ' + JSON.stringify(report) + '\n')
    expect(report.chars).toBeGreaterThan(500_000)
    // Above the highlight cap the fence stays plain: no tokenizer pass, no
    // 7.7 MB of markup, no long task.
    expect(report.highlightedFences).toBe(0)
  })

  it('settles one large fence that is still within the highlight cap', async () => {
    const report = await measureSettle(oneFenceSource(LARGE_FENCE_LINES), 1)
    process.stdout.write('markdown-blocks large: ' + JSON.stringify(report) + '\n')
    expect(report.highlightedFences).toBe(1)
  })

  it('settles a reply with 50 fenced code blocks', async () => {
    const report = await measureSettle(manyFencesSource(), FENCE_COUNT)
    process.stdout.write('markdown-blocks fifty: ' + JSON.stringify(report) + '\n')
    expect(report.highlightedFences).toBe(FENCE_COUNT)
  })

  it('streams one growing open fence', () => {
    const { root, container } = mount()
    const source = BT + 'ts\n' + fenceBody(STREAM_LINES)
    const started = performance.now()
    let maxFrameMs = 0
    let frames = 0
    for (let end = STREAM_CHUNK_CHARS; end <= source.length; end += STREAM_CHUNK_CHARS) {
      const frameStart = performance.now()
      flushSync(() => {
        root.render(createElement(MarkdownText, { text: source.slice(0, end), streaming: true }))
      })
      maxFrameMs = Math.max(maxFrameMs, performance.now() - frameStart)
      frames++
    }
    const totalMs = performance.now() - started
    const report = {
      frames,
      totalMs: Math.round(totalMs),
      maxFrameMs: Math.round(maxFrameMs * 10) / 10,
      avgFrameMs: Math.round((totalMs / frames) * 100) / 100,
      chars: source.length,
    }
    process.stdout.write('markdown-blocks stream: ' + JSON.stringify(report) + '\n')
    expect(container.textContent).toContain('const value1')
    root.unmount()
    container.remove()
  })
})
