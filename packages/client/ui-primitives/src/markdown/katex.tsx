/**
 * TeX-to-React via KaTeX, replicating the rehype-katex pipeline this renderer
 * replaced: the same three-arm error chain (strict render, `strict: 'ignore'`
 * retry, error span) and a DOM-identical element tree, so settled math keeps
 * its exact markup. KaTeX emits an HTML string; the browser's own HTML parser
 * (`DOMParser`, applying the spec's SVG/MathML foreign-content attribute
 * adjustments KaTeX output relies on) turns it into a tree this module maps
 * onto React elements — KaTeX output is a static span/MathML/SVG vocabulary
 * with no raw user HTML, the same trust shiki's tree gets in CodeBlock.
 *
 * React 18 has no MathML support, so the `.katex-mathml` subtree's elements
 * land in the HTML namespace — exactly as they did under the replaced
 * hast-util-to-jsx-runtime pipeline. The visual arm is the `.katex-html`
 * span tree; the MathML arm serves assistive technology, which reads it by
 * tag name regardless of namespace.
 *
 * The engine and its stylesheet are imported on demand rather than at boot:
 * KaTeX is the largest single client dependency, and only a session whose
 * transcript contains math ever pays for it. A math node renders its TeX
 * source until the import lands, then {@link MathNode} re-renders through
 * {@link renderTexToReact} — the same plain-then-upgrade shape the lazy
 * grammar set uses in `highlight.ts`. An import that fails (an unreachable
 * chunk, a blocked CDN path) leaves math as readable TeX source: the failure is
 * reported once, the latch reopens on a doubling backoff, and nothing in the
 * transcript breaks. Every streaming chunk re-renders the math tail, so the
 * backoff — not the render rate — decides how often a failed import is retried.
 */

import { createElement, useMemo, useSyncExternalStore } from 'react'
import type { CSSProperties, ReactNode } from 'react'

/** The dynamically imported KaTeX namespace. */
type KatexImport = typeof import('katex')
/** KaTeX's default export — the module's own `renderToString` surface. */
type KatexEngine = KatexImport['default']

/**
 * Delay before the first retry of a failed engine import, doubled on each
 * consecutive failure up to {@link RETRY_MAX_DELAY_MS}. A fixed scheduling
 * heuristic, not a deployment setting.
 */
const RETRY_BASE_DELAY_MS = 1_000

/** Ceiling on the retry backoff, so an unreachable chunk is re-requested at a bounded rate. */
const RETRY_MAX_DELAY_MS = 30_000

/** The engine once loaded, so every later math node typesets synchronously. */
let engine: KatexEngine | undefined
/** Whether the dynamic import has been started, so it is requested exactly once. */
let requested = false
/** Whether a failed import has been reported, so a math-heavy session logs it once. */
let failureReported = false
/** Consecutive failed imports, which set the next retry's backoff. */
let failedImports = 0
/** Earliest time the next import attempt may start. */
let retryAt = 0
/** Subscribers re-rendered after the engine registers (React callers). */
const listeners = new Set<() => void>()
/** Bumped when the engine lands; the `useSyncExternalStore` snapshot. */
let loadCount = 0

/**
 * Subscribe to the KaTeX engine finishing its lazy import, so a math node that
 * rendered its source while the engine loaded can typeset itself. Uses the
 * `useSyncExternalStore` subscribe signature; pair it with
 * {@link katexLoadCount} as the snapshot.
 * @param listener - invoked (no args) once the engine is available.
 * @returns a disposer that removes the listener.
 */
export function subscribeKatexLoaded(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * The engine load counter — a value that changes when the engine lands, so a
 * `useSyncExternalStore` snapshot re-renders the subscriber.
 * @returns the current load count.
 */
export function katexLoadCount(): number {
  return loadCount
}

/**
 * Ensure the KaTeX engine and its stylesheet are loaded. The stylesheet rides
 * the same dynamic import so it stays out of the boot stylesheet bundle: KaTeX
 * markup without its sheets would draw misplaced glyphs.
 * @returns the engine, or undefined while the import is still in flight.
 */
function ensureEngine(): KatexEngine | undefined {
  if (engine !== undefined) return engine
  // Re-renders arrive per streaming chunk; the backoff, not the render rate,
  // decides when a failed import is retried.
  if (!requested && Date.now() >= retryAt) {
    requested = true
    void Promise.all([import('katex'), import('katex/dist/katex.min.css')])
      .then(([module]) => {
        engine = module.default
        loadCount += 1
        for (const listener of listeners) listener()
      })
      .catch((error: unknown) => {
        // Math stays readable as its TeX source. Reopen the latch behind the
        // backoff so a later math node retries the import, and report once: a
        // transcript with many math nodes would otherwise repeat the same
        // failure per node and, while streaming, per chunk.
        requested = false
        failedImports += 1
        retryAt = Date.now() + Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failedImports - 1))
        if (failureReported) return
        failureReported = true
        console.error('math rendering: the KaTeX module failed to load; showing TeX source', error)
      })
  }
  return undefined
}

/**
 * Convert one inline `style` attribute string into React's style object.
 * KaTeX emits only plain kebab-case declarations (no custom properties and no
 * nameless declarations), so camel-casing the property is the whole mapping.
 */
function styleObject(css: string): CSSProperties {
  const style: Record<string, string> = {}
  for (const declaration of css.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon === -1) continue
    const name = declaration.slice(0, colon).trim()
    const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    style[key] = declaration.slice(colon + 1).trim()
  }
  return style
}

/** Map one parsed DOM node onto a React element (text nodes pass through). */
function domToReact(node: ChildNode, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  /* v8 ignore next 2 -- KaTeX output holds only elements and text; other
     node kinds cannot appear in its serialized vocabulary. */
  if (node.nodeType !== Node.ELEMENT_NODE) return null
  const element = node as Element
  const props: Record<string, unknown> = { key }
  for (const attribute of element.attributes) {
    if (attribute.name === 'class') props['className'] = attribute.value
    else if (attribute.name === 'style') props['style'] = styleObject(attribute.value)
    else props[attribute.name] = attribute.value
  }
  const children = [...element.childNodes].map(domToReact)
  return children.length === 0
    ? createElement(element.localName, props)
    : createElement(element.localName, props, ...children)
}

/**
 * Render TeX source to React elements through the loaded KaTeX engine.
 * @param value - The TeX source (math node value; fenced `math` blocks append
 * their trailing newline to match the replaced pipeline's text extraction).
 * @param displayMode - Display (block) versus inline rendering.
 * @returns KaTeX's element tree, the TeX source while the engine import is
 * still in flight, or the error span when the source does not parse (colored
 * with KaTeX's stock `errorColor`, matching rehype-katex).
 */
function renderTexToReact(value: string, displayMode: boolean): ReactNode {
  const katex = ensureEngine()
  // The TeX source reads as ordinary text — what a streaming render shows for
  // math — so a pending node looks like unfinished prose, not a broken formula.
  if (katex === undefined) return <span data-katex-pending="">{value}</span>
  let html: string
  try {
    html = katex.renderToString(value, { displayMode, throwOnError: true })
  } catch (error) {
    try {
      html = katex.renderToString(value, { displayMode, strict: 'ignore', throwOnError: false })
    } catch {
      // KaTeX renders ParseErrors itself under throwOnError: false; only its
      // internal errors reach here, so mirror rehype-katex's manual span.
      /* v8 ignore next 8 */
      return (
        <span
          className="katex-error"
          style={{ color: '#cc0000' }}
          title={String(error)}
        >
          {value}
        </span>
      )
    }
  }
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  return [...parsed.body.childNodes].map(domToReact)
}

/**
 * Typeset one TeX node. Renders the TeX source until the lazily imported
 * engine lands and the source again whenever `value` changes, so a settled
 * message with math upgrades in place instead of remounting.
 * @param props - `value` is the TeX source, `displayMode` selects display
 * (block) versus inline rendering.
 * @returns the typeset node, or the TeX source while the engine loads.
 */
export function MathNode({ value, displayMode }: {
  value: string
  displayMode: boolean
}) {
  // Re-render when the engine finishes loading, so math that drew its source
  // while the import was in flight typesets itself. The snapshot value is
  // opaque; only its change across renders drives the memo.
  const loaded = useSyncExternalStore(subscribeKatexLoaded, katexLoadCount, katexLoadCount)
  const content = useMemo(() => renderTexToReact(value, displayMode), [value, displayMode, loaded])
  return <>{content}</>
}
