// @vitest-environment jsdom
// The KaTeX import can fail (an unreachable chunk). Math then stays readable as
// its TeX source, the failure is reported once, and later math nodes retry
// behind an exponential backoff: the streaming tail re-renders per chunk, so
// the render rate must not become the retry rate.
// This spec owns the failure path, so it must be the only math render in its
// file: the engine latch is module state.
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const attempts = vi.hoisted(() => ({ count: 0 }))

vi.mock('katex', () => {
  attempts.count += 1
  throw new Error('katex chunk unreachable')
})

const { MathNode } = await import('../src/markdown/katex.tsx')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const RETRY_MAX_DELAY_MS = 30_000

/** Let a started import attempt settle (it rejects with the mocked failure). */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
}

describe('MathNode with an unreachable engine', () => {
  it('keeps the TeX source, reports once, and backs off instead of retrying per render', { timeout: 60_000 }, async () => {
    const clock = vi.spyOn(Date, 'now')
    let now = 1_000_000
    clock.mockImplementation(() => now)
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    const mathAt = (value: string): void => { render(<MathNode value={value} displayMode />) }

    const first = render(<MathNode value="E = mc^2" displayMode={false} />)
    await waitFor(() => { expect(attempts.count).toBe(1) })
    // The source is what the reader sees; no error styling, no crash.
    expect(first.container.querySelector('.katex')).toBeNull()
    expect(first.container.querySelector('[data-katex-pending]')?.textContent).toBe('E = mc^2')
    expect(reported).toHaveBeenCalledTimes(1)

    // Every streaming chunk re-renders the math tail. Inside the backoff window
    // those renders issue no request, and the failure stays reported once.
    now += 999
    const second = render(<MathNode value="x + y" displayMode />)
    await settle()
    expect(attempts.count).toBe(1)
    expect(second.container.querySelector('[data-katex-pending]')?.textContent).toBe('x + y')
    expect(reported).toHaveBeenCalledTimes(1)

    // The window expires: the next math render retries the import once, then the
    // wait doubles per consecutive failure — 2 s, 4 s, 8 s, 16 s, then the
    // ceiling — so an unreachable chunk is re-requested at a bounded rate.
    now += 1
    mathAt('retry-1')
    await waitFor(() => { expect(attempts.count).toBe(2) })
    for (const waitMs of [2_000, 4_000, 8_000, 16_000, RETRY_MAX_DELAY_MS]) {
      const before = attempts.count
      now += waitMs - 1
      mathAt(`inside-${String(waitMs)}`)
      await settle()
      expect(attempts.count).toBe(before)
      now += 1
      mathAt(`after-${String(waitMs)}`)
      await waitFor(() => { expect(attempts.count).toBe(before + 1) })
    }
    // Retries keep running at the ceiling rather than stopping, and the failure
    // is still reported exactly once.
    expect(reported).toHaveBeenCalledTimes(1)
  })
})
