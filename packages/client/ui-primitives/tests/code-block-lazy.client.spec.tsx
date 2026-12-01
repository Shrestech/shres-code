// @vitest-environment jsdom
// A fence whose language loads lazily: the scheduled highlight pass and the
// grammar import race, and whichever finishes last produces the highlighted
// block — the pass records "no grammar yet" and retries when the grammar's load
// count moves. This file must not warm any grammar first.
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeBlock } from '../src/markdown/CodeBlock.tsx'

afterEach(cleanup)

describe('CodeBlock with a lazily loaded grammar', () => {
  it('starts plain and ends highlighted once the grammar registers', async () => {
    const view = render(<CodeBlock code={'def f(): pass'} lang="py" />)
    // The settling commit is plain: the highlight pass is queued, and the
    // grammar it needs has not been imported yet.
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.container.querySelector('[data-highlight-pending]')).not.toBeNull()
    await expect.poll(() => view.container.querySelector('pre.shiki'), { timeout: 15_000 }).not.toBeNull()
    expect(view.container.querySelector('[data-highlight-pending]')).toBeNull()
  })
})
