// @vitest-environment jsdom
// The KaTeX import can fail (an unreachable chunk). Math then stays readable as
// its TeX source, the failure is reported once, and a later math node retries.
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

afterEach(cleanup)

describe('MathNode with an unreachable engine', () => {
  it('keeps the TeX source, reports the failure once, and retries on a later node', { timeout: 60_000 }, async () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const first = render(<MathNode value="E = mc^2" displayMode={false} />)
      await waitFor(() => { expect(attempts.count).toBe(1) })
      // The source is what the reader sees; no error styling, no crash.
      expect(first.container.querySelector('.katex')).toBeNull()
      expect(first.container.querySelector('[data-katex-pending]')?.textContent).toBe('E = mc^2')
      expect(reported).toHaveBeenCalledTimes(1)

      // The latch reset: a later math node tries the import again, and the
      // failure is not reported a second time.
      const second = render(<MathNode value="x + y" displayMode />)
      await waitFor(() => { expect(attempts.count).toBe(2) })
      expect(second.container.querySelector('[data-katex-pending]')?.textContent).toBe('x + y')
      expect(reported).toHaveBeenCalledTimes(1)
    } finally {
      reported.mockRestore()
    }
  })
})
