// @vitest-environment jsdom
// The KaTeX engine is imported on demand: a math node renders its TeX source
// until the import lands, then typesets through the same renderTexToReact path
// settled math always used. This spec owns the load lifecycle, so it is the
// only math render in its file — a warm-up render would find the engine cached
// and the pending-state assertions below could never hold.
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MathNode } from '../src/markdown/katex.tsx'

afterEach(cleanup)

describe('MathNode', () => {
  it('renders the TeX source until the engine lands, then typesets in place', { timeout: 60_000 }, async () => {
    // Two nodes mount before the import resolves: the in-flight import is
    // requested once for both, and neither typesets early.
    const inline = render(<MathNode value="E = mc^2" displayMode={false} />)
    const display = render(<MathNode value="x + y" displayMode />)
    expect(inline.container.querySelector('[data-katex-pending]')?.textContent).toBe('E = mc^2')
    expect(display.container.querySelector('[data-katex-pending]')?.textContent).toBe('x + y')
    expect(inline.container.querySelector('.katex')).toBeNull()

    await waitFor(() => {
      if (inline.container.querySelector('.katex') === null) throw new Error('not typeset yet')
    }, { timeout: 10_000 })
    expect(display.container.querySelector('.katex-display')).not.toBeNull()
    expect(display.container.querySelector('[data-katex-pending]')).toBeNull()
    expect(inline.container.textContent).toContain('mc')
  })

  it('typesets synchronously once the engine is cached, and retypesets a changed value', () => {
    const view = render(<MathNode value="a" displayMode={false} />)
    expect(view.container.querySelector('.katex')).not.toBeNull()
    expect(view.container.querySelector('[data-katex-pending]')).toBeNull()
    view.rerender(<MathNode value="b^2" displayMode={false} />)
    expect(view.container.querySelector('.katex annotation')?.textContent).toBe('b^2')
  })
})
