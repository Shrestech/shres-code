// @vitest-environment jsdom
// CodeBlock + the shiki singleton: registered grammars highlight into token
// spans colored by --shiki-* custom properties; unknown/absent languages take
// the identical-geometry plain arm; aliases resolve; the trailing newline is
// display-trimmed. MarkdownText's fence route is pinned in markdown.spec.tsx
// alongside the rest of the markdown family.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { CodeBlock } from '../src/markdown/CodeBlock.tsx'
import { cachedHighlightToHtml, highlightToHtml } from '../src/markdown/highlight.ts'
import { awaitHighlighted } from './highlight-ready.ts'

afterEach(cleanup)

beforeEach(() => {
  vi.useRealTimers()
})

describe('highlightToHtml', () => {
  it('highlights a registered grammar into css-variables token spans', () => {
    const html = highlightToHtml('const x: number = 1', 'typescript')
    expect(html).toContain('pre class="shiki css-variables"')
    expect(html).toContain('var(--shiki-')
  })

  it.each([['ts'], ['js'], ['bash'], ['sh'], ['jsonc']])('resolves the %s alias', (alias) => {
    expect(highlightToHtml('x', alias)).toContain('shiki')
  })

  it('returns undefined for unknown or absent languages', () => {
    expect(highlightToHtml('x', 'cobol')).toBeUndefined()
    expect(highlightToHtml('x', undefined)).toBeUndefined()
  })

  // Every read-tool language hint whose grammar loads lazily (the boot set —
  // ts/js/shell/sh/json — is covered above). Touching each one drives its own
  // dynamic import thunk, so the whole LAZY_GRAMMARS table is exercised.
  const LAZY_ALIASES = [
    'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'cs', 'kotlin', 'swift', 'php',
    'yaml', 'toml', 'ini', 'md', 'mdx', 'html', 'css', 'scss', 'less', 'sql',
    'xml', 'lua',
  ]

  it('remembers a finished pass for the same source and language', () => {
    const html = highlightToHtml('const remembered = 1', 'ts')
    expect(cachedHighlightToHtml('const remembered = 1', 'ts')).toBe(html)
    // A different source or hint is a miss, and an unknown language never caches.
    expect(cachedHighlightToHtml('const remembered = 2', 'ts')).toBeUndefined()
    expect(cachedHighlightToHtml('const remembered = 1', 'bash')).toBeUndefined()
    expect(highlightToHtml('memo miss', 'cobol')).toBeUndefined()
    expect(cachedHighlightToHtml('memo miss', 'cobol')).toBeUndefined()
  })

  it('keeps the memo bounded, dropping the oldest pass first', () => {
    // 40 distinct fences force eviction past the 32-entry bound.
    for (let index = 0; index < 40; index++) highlightToHtml(`const bound = ${index}`, 'ts')
    expect(cachedHighlightToHtml('const bound = 39', 'ts')).toBeDefined()
    expect(cachedHighlightToHtml('const bound = 0', 'ts')).toBeUndefined()
  })

  it('re-records a repeated pass without retaining it twice', () => {
    const html = highlightToHtml('const repeated = 1', 'ts')
    // The same source and hint again: the entry moves to the newest slot with
    // one copy of its characters, so a replay still renders from the memo.
    expect(highlightToHtml('const repeated = 1', 'ts')).toBe(html)
    expect(cachedHighlightToHtml('const repeated = 1', 'ts')).toBe(html)
  })

  it('keeps the memo bounded by retained characters as well as entry count', { timeout: 120_000 }, () => {
    // A fence far below the character budget, repeated, still keeps the most
    // recent passes: the byte bound never turns a small pass into a miss.
    const large = (serial: number): string => Array.from(
      { length: 1_500 },
      (_, line) => `const wide${String(line)} = '${'x'.repeat(40)}'`,
    ).join('\n') + `\n// revision ${String(serial)}`
    for (let serial = 0; serial < 8; serial += 1) highlightToHtml(large(serial), 'ts')
    expect(cachedHighlightToHtml(large(7), 'ts')).toBeDefined()
    // Eight passes of this size retain more characters than the budget allows,
    // so the earliest is dropped even though only eight entries exist.
    expect(cachedHighlightToHtml(large(0), 'ts')).toBeUndefined()
  })

  // Importing 22 grammar modules takes longer than the default test budget under
  // coverage instrumentation, so this case owns its timeout instead of racing it.
  it('lazily loads every read-card grammar: plain first, highlighted after load', { timeout: 60_000 }, async () => {
    // First touch returns the plain fallback (undefined) and starts the import.
    for (const alias of LAZY_ALIASES) expect(highlightToHtml('x', alias)).toBeUndefined()
    // Once every grammar has registered, the same call highlights.
    await vi.waitFor(() => {
      for (const alias of LAZY_ALIASES) expect(highlightToHtml('x', alias)).toContain('shiki')
    }, { timeout: 45_000 })
  })
})

describe('CodeBlock', () => {
  it('renders the highlighted tree for TypeScript', async () => {
    const view = render(<CodeBlock code={'const a = 1\n'} lang="ts" />)
    await awaitHighlighted(view.container)
    const pre = view.container.querySelector('pre.shiki')
    expect(pre).not.toBeNull()
    expect(pre!.textContent).toBe('const a = 1')
    expect(pre!.querySelectorAll('span[style]').length).toBeGreaterThan(1)
  })

  it('renders plain first and marks the block while its highlight is queued', async () => {
    const view = render(<CodeBlock code={'const queuedFirst = 1\n'} lang="ts" />)
    // The settling commit stays plain: the highlight lands in an idle slice.
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.container.querySelector('pre code')?.textContent).toBe('const queuedFirst = 1')
    expect(view.container.querySelector('[data-highlight-pending]')).not.toBeNull()
    await awaitHighlighted(view.container)
    expect(view.container.querySelector('pre.shiki')).not.toBeNull()
    expect(view.container.querySelector('[data-highlight-pending]')).toBeNull()
  })

  it('leaves source above the highlight cap plain and never queues it', async () => {
    // Past the 40,000-character cap: shiki's markup for a fence this size is the
    // long task the cap exists to avoid.
    const long = Array.from({ length: 4_000 }, (_, index) => 'const capped' + String(index) + ' = ' + String(index)).join('\n')
    expect(long.length).toBeGreaterThan(40_000)
    const view = render(<CodeBlock code={long} lang="ts" />)
    expect(view.container.querySelector('[data-highlight-pending]')).toBeNull()
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.container.querySelector('pre code')?.textContent).toBe(long)
  })

  it('upgrades in a requestIdleCallback slice when the runtime provides one, and cancels on unmount', () => {
    const callbacks: (() => void)[] = []
    const cancelled: number[] = []
    const request = vi.fn((callback: () => void) => {
      callbacks.push(callback)
      return callbacks.length
    })
    Object.defineProperty(globalThis, 'requestIdleCallback', { configurable: true, value: request })
    Object.defineProperty(globalThis, 'cancelIdleCallback', {
      configurable: true,
      value: (handle: number) => { cancelled.push(handle) },
    })
    try {
      const view = render(<CodeBlock code={'const idleSlice = 1\n'} lang="ts" />)
      expect(request).toHaveBeenCalledTimes(1)
      expect(view.container.querySelector('pre.shiki')).toBeNull()
      // An unmounting block drops its queued slice instead of highlighting
      // off-screen, and a slice the runtime runs anyway cannot set state after
      // the unmount.
      view.unmount()
      expect(cancelled).toEqual([1])
      expect(() => { callbacks[0]?.() }).not.toThrow()
    } finally {
      Reflect.deleteProperty(globalThis, 'requestIdleCallback')
      Reflect.deleteProperty(globalThis, 'cancelIdleCallback')
    }
  })

  it('renders the plain arm for an unknown language with the text verbatim', async () => {
    const view = render(<CodeBlock code={'IDENTIFICATION DIVISION.'} lang="cobol" />)
    // No grammar means no highlight in any later pass: the queued marker clears
    // and the block keeps its plain arm.
    await awaitHighlighted(view.container)
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.getByText('IDENTIFICATION DIVISION.')).toBeTruthy()
  })

  it('renders the plain arm when no language is given', () => {
    const view = render(<CodeBlock code="plain text" />)
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.getByText('plain text')).toBeTruthy()
  })

  it('shows the language banner and copies the pre textContent', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    render(<CodeBlock code={'const a = 1\n'} lang="ts" />)
    expect(screen.getByText('ts')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('const a = 1')
    // Flush the clipboard promise under fake timers before asserting the label.
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy()
    // While the ok label is showing, further clicks are no-ops.
    fireEvent.click(screen.getByRole('button', { name: 'Copied' }))
    expect(writeText).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
  })

  it('does not claim success when clipboard.writeText rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    render(<CodeBlock code="plain body" />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull()
  })

  it('falls back to execCommand when clipboard.writeText is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    const exec = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: exec,
    })
    render(<CodeBlock code="plain body" />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(exec).toHaveBeenCalledWith('copy')
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
  })

  it('renders a remembered fence highlighted in the remount commit', async () => {
    const first = render(<CodeBlock code={'const remount = 1\n'} lang="ts" />)
    await awaitHighlighted(first.container)
    expect(first.container.querySelector('pre.shiki')).not.toBeNull()
    first.unmount()
    // The highlighter's memo serves the remount synchronously: no plain frame and
    // no queued pass.
    const second = render(<CodeBlock code={'const remount = 1\n'} lang="ts" />)
    expect(second.container.querySelector('pre.shiki')).not.toBeNull()
    expect(second.container.querySelector('[data-highlight-pending]')).toBeNull()
  })

  it('does not claim success when execCommand throws or is absent', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        throw new Error('denied')
      },
    })
    const denied = render(<CodeBlock code="plain body" />)
    fireEvent.click(denied.getByRole('button', { name: 'Copy' }))
    await Promise.resolve()
    expect(denied.getByRole('button', { name: 'Copy' })).toBeTruthy()
    denied.unmount()

    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: undefined,
    })
    const absent = render(<CodeBlock code="plain body" />)
    fireEvent.click(absent.getByRole('button', { name: 'Copy' }))
    await Promise.resolve()
    expect(absent.getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect(absent.queryByRole('button', { name: 'Copied' })).toBeNull()
  })
})
