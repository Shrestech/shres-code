// @vitest-environment jsdom
// A fence whose language loads lazily: the scheduled highlight pass and the
// grammar import race, and whichever finishes last produces the highlighted
// block — the pass records "no grammar yet" and retries when the grammar's load
// count moves. This file must not warm any grammar first.
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CodeBlock } from '../src/markdown/CodeBlock.tsx'
import { highlightToHtml } from '../src/markdown/highlight.ts'
import { awaitHighlighted } from './highlight-ready.ts'

afterEach(cleanup)

describe('CodeBlock with a lazily loaded grammar', () => {
  // A grammar's dynamic import plus its registration can outlast the default
  // test budget under coverage instrumentation.
  it('starts plain and ends highlighted once the grammar registers', { timeout: 60_000 }, async () => {
    const view = render(<CodeBlock code={'def f(): pass'} lang="py" />)
    // The settling commit is plain: the highlight pass is queued, and the
    // grammar it needs has not been imported yet.
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.container.querySelector('[data-highlight-pending]')).not.toBeNull()
    await expect.poll(() => view.container.querySelector('pre.shiki'), { timeout: 15_000 }).not.toBeNull()
    expect(view.container.querySelector('[data-highlight-pending]')).toBeNull()
  })

  it('keeps a highlighted fence on screen while another language loads', { timeout: 60_000 }, async () => {
    // An eager grammar first: highlighted, and remembered by the highlighter.
    const view = render(<CodeBlock code={'const grammarFlash = 1'} lang="ts" />)
    await awaitHighlighted(view.container)
    expect(view.container.querySelector('pre.shiki')).not.toBeNull()
    // A different fence's language finishes importing, which moves the grammar
    // load count every CodeBlock subscribes to. This fence keeps its markup
    // instead of falling back to plain while a re-pass runs.
    await expect.poll(() => highlightToHtml('x', 'toml'), { timeout: 15_000 }).toContain('shiki')
    view.rerender(<CodeBlock code={'const grammarFlash = 1'} lang="ts" />)
    expect(view.container.querySelector('pre.shiki')).not.toBeNull()
    expect(view.container.querySelector('pre:not(.shiki)')).toBeNull()
    expect(view.container.querySelector('[data-highlight-pending]')).toBeNull()
  })
})
