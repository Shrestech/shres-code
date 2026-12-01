// Warm-up for specs that assert settled math. The KaTeX engine is imported on
// demand, so a spec renders one math node and waits for it before asserting:
// afterwards the engine is cached and the spec's own renders typeset
// synchronously.
import { render, waitFor } from '@testing-library/react'
import { MathNode } from '../src/markdown/katex.tsx'

/** Render one math node and await the lazy KaTeX engine's import. */
export async function awaitKatexEngine(): Promise<void> {
  const view = render(<MathNode value="x" displayMode={false} />)
  await waitFor(() => {
    if (view.container.querySelector('.katex') === null) throw new Error('the KaTeX engine has not loaded yet')
  }, { timeout: 10_000 })
  view.unmount()
}
