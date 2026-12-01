// Warm-up helper for specs that assert highlighted fences. CodeBlock schedules
// its highlight after the commit that produced the block, so a spec awaits
// this marker instead of guessing frames.
import { waitFor } from '@testing-library/react'

/**
 * Wait until every code block in `container` finished its scheduled highlight.
 * @param container - the rendered container to watch.
 */
export async function awaitHighlighted(container: HTMLElement): Promise<void> {
  await waitFor(() => {
    if (container.querySelector('[data-highlight-pending]') !== null) throw new Error('a fence is still highlighting')
  }, { timeout: 15_000 })
}
