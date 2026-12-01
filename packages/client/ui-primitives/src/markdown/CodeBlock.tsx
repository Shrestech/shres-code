// CodeBlock: one code surface for every consumer — markdown fences, the
// run_code program body, and the details panel's raw args/output — with
// shiki highlighting for the registered grammars and an identical-geometry
// plain fallback for everything else. Chrome (language banner + copy) matches
// deepsuite `@deepseek/md` code blocks; token colors stay on `--shiki-*`.
//
// Highlighting is scheduled after the commit that produces the block, one fence
// per idle slice, so a settled reply with many fences costs one short task each
// instead of a single commit that typesets every fence; a fence already in the
// highlighter's memo renders its markup in the commit. Source above
// HIGHLIGHT_MAX_CHARS stays plain, because shiki's markup is an order of
// magnitude larger than its input and tokenizing it is the long task this
// scheduling exists to avoid.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import clsx from 'clsx'
import { writeClipboard } from '../clipboard.ts'
import { cachedHighlightToHtml, grammarLoadCount, highlightToHtml, subscribeGrammarLoaded } from './highlight.ts'
import css from './CodeBlock.module.css'

/**
 * Longest source that highlights. Above it the block renders plain: shiki's
 * output runs about twelve bytes of markup per source byte (a 20,000-line
 * fence produced 7.7 MB), so tokenizing and inserting it costs hundreds of
 * milliseconds. The text stays selectable, searchable, and copyable either
 * way; only the token colors are dropped.
 */
const HIGHLIGHT_MAX_CHARS = 40_000

/** Forced idle-callback deadline, so a busy browser still upgrades a fence. */
const HIGHLIGHT_IDLE_TIMEOUT_MS = 1_000

export interface CodeBlockProps {
  /** The source text, rendered verbatim (trailing newline trimmed for display). */
  code: string
  /** Grammar hint (markdown fence info string or a fixed caller id); unknown = plain. */
  lang?: string | undefined
  /** Extra class merged onto the wrapper (callers position; this component draws). */
  className?: string | undefined
  /** Copy-button idle label; the owner passes localized copy (this package is cordis-free, so copy arrives via props). */
  copyLabel?: string | undefined
  /** Copy-button label during the post-copy confirmation window. */
  copiedLabel?: string | undefined
}

/** One finished highlight pass, keyed by the input it was computed for. */
interface HighlightResult {
  text: string
  lang: string | undefined
  /** The lazy-grammar load count the pass ran under, so a later grammar load retries it. */
  loaded: number
  html: string | undefined
}

/**
 * Run `task` in a browser idle slice, falling back to a macrotask where
 * `requestIdleCallback` is unavailable (jsdom, non-browser runtimes).
 * @param task - the work to run.
 * @returns a canceller for the queued work.
 */
function scheduleIdle(task: () => void): () => void {
  if (typeof requestIdleCallback !== 'function') {
    const timer = setTimeout(task, 0)
    return () => { clearTimeout(timer) }
  }
  const handle = requestIdleCallback(task, { timeout: HIGHLIGHT_IDLE_TIMEOUT_MS })
  return () => { cancelIdleCallback(handle) }
}

/**
 * Render one code surface with a language banner and copy control.
 * @param props - see {@link CodeBlockProps}.
 * @returns the code block element.
 */
export function CodeBlock({
  code,
  lang,
  className,
  copyLabel = 'Copy',
  copiedLabel = 'Copied',
}: CodeBlockProps) {
  const trimmed = code.endsWith('\n') ? code.slice(0, -1) : code
  // Re-render when a lazy grammar finishes loading, so a fence that showed plain
  // text while its language's grammar imported picks up highlighting. The
  // snapshot value is opaque; only its change across renders drives the memo.
  const loaded = useSyncExternalStore(subscribeGrammarLoaded, grammarLoadCount, grammarLoadCount)
  const [result, setResult] = useState<HighlightResult | null>(null)
  // A remount or a repeated fence renders the memoized markup in the commit.
  const remembered = cachedHighlightToHtml(trimmed, lang)
  // The last pass for this exact source and language, whatever grammar load count
  // it ran under: it keeps rendering while a re-pass runs, so a lazy grammar
  // loading elsewhere in the session never flashes a highlighted fence plain.
  const previous = result !== null && result.text === trimmed && result.lang === lang ? result.html : undefined
  const current = result !== null && result.text === trimmed && result.lang === lang && result.loaded === loaded
  const highlightable = lang !== undefined && trimmed.length <= HIGHLIGHT_MAX_CHARS
  const queued = highlightable && remembered === undefined && !current
  useEffect(() => {
    // Nothing to queue for plain blocks (no grammar hint, or over the size cap).
    if (!queued) return
    let cancelled = false
    const cancel = scheduleIdle(() => {
      if (cancelled) return
      // `undefined` is a real answer — no grammar for this label, or its lazy
      // grammar is still importing — and recording it stops the retry until the
      // load count or the source changes.
      setResult({ text: trimmed, lang, loaded, html: highlightToHtml(trimmed, lang) })
    })
    return () => {
      cancelled = true
      cancel()
    }
  }, [trimmed, lang, loaded, queued])
  const html = remembered ?? previous
  const rootRef = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)

  const onCopy = useCallback(() => {
    if (copied) return
    /* v8 ignore next -- both arms always mount a <pre>; trimmed is the
       typed fallback if the DOM shape ever diverges. */
    const text = rootRef.current?.querySelector('pre')?.textContent ?? trimmed
    void writeClipboard(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      window.setTimeout(() => { setCopied(false) }, 1000)
    })
  }, [copied, trimmed])

  const body = html === undefined
    ? (
      <pre className={css.plain}><code>{trimmed}</code></pre>
    )
    : (
  // shiki's output is a static span tree it generated from `code` (no user
  // HTML passes through), the sanctioned innerHTML consumption path per
  // shiki's own docs.
      <div dangerouslySetInnerHTML={{ __html: html }} />
    )

  return (
    <div
      ref={rootRef}
      className={clsx(css.block, 'md-code-block', className)}
      // Marks a block whose highlight is still queued, so a test (and the
      // stress harness) can await the steady state instead of guessing frames.
      data-highlight-pending={queued ? '' : undefined}
    >
      <div className={css.bannerWrap}>
        <div className={css.banner}>
          <div className={css.infostring}>{lang ?? ''}</div>
          <div className={css.action}>
            <button type="button" className={css.copyButton} onClick={onCopy}>
              {copied ? copiedLabel : copyLabel}
            </button>
          </div>
        </div>
      </div>
      {body}
    </div>
  )
}
