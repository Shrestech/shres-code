// @vitest-environment jsdom
// A fence whose language loads lazily: the deferred pass runs before the grammar
// registers, records no highlight, and retries once the grammar load count moves
// — the same plain-then-highlight shape the grammar loader defines, now behind
// the idle-scheduled pass. This file must not warm the grammars first.
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeBlock } from '../src/markdown/CodeBlock.tsx'
import { awaitHighlighted } from './highlight-ready.ts'

afterEach(cleanup)

describe('CodeBlock with a lazily loaded grammar', () => {
  it('stays plain until the grammar registers, then highlights', async () => {
    const view = render(<CodeBlock code={'def f(): pass'} lang="py" />)
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    await awaitHighlighted(view.container)
    // The first pass had no grammar to highlight with, so the block is plain...
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    // ...until the grammar registers, which retries the scheduled pass.
    await expect.poll(() => view.container.querySelector('pre.shiki'), { timeout: 15_000 }).not.toBeNull()
  })
})
