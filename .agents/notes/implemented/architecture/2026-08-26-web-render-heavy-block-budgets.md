# Agent Note: Render-cost budgets for heavy markdown blocks and tool bodies

Status: implemented

## Problem

A reply that settles with heavy material does its most expensive work in one synchronous commit, and the surfaces that display that material keep re-doing work they have already finished. Four costs, all reproduced in the jsdom stress lane (`apps/web/stress-tests/markdown-blocks.stress.ts`):

- **The finalize swap.** A streaming reply renders its fences plain; the settled render highlights every fence in the commit that produces it, and no fence was ever too large to highlight. A 20,000-line fence produced 7.7 MB of shiki markup inside a 2.8 s commit on the reference machine.
- **The unbounded streaming tail.** The incremental parser freezes all but the trailing blocks, so a single growing fence stays in the tail and re-parses from its opening line on every chunk — the one construct the freeze scheme cannot help with, and the reason a long fenced reply costs quadratic parse work.
- **Capped blocks doing uncapped work.** `ReadBlock` tokenized every line of a returned window for the eight or sixteen lines it drew — a full window of 2,000 lines cost 71 ms of tokenizing to draw 16 rows — and the chat row's expanded terminal body passed `maxLines={Infinity}`, so expanding a long command rendered its whole output.
- **KaTeX at boot.** The math engine and its stylesheet were static imports of the markdown renderer, so every session loaded both before it could draw anything, whether or not a single message contained math.

## Decision

Each cost gets a bound where the work is done, not a cheaper version of the same unbounded work.

- **Fence highlighting leaves the settle commit** ([CodeBlock.tsx](../../../../packages/client/ui-primitives/src/markdown/CodeBlock.tsx)): a fence renders its plain arm and schedules one `highlightToHtml` pass in a browser idle slice (`requestIdleCallback`, or a macrotask where the runtime has none), so a replied-with-50-fences commit costs one short task per fence instead of one commit that highlights all of them. Source above 40,000 characters stays plain: shiki's output runs about twelve bytes of markup per source byte, and the tokenize-plus-insert of a fence that size is itself the long task the scheduling exists to avoid. The cap is a `CodeBlock` prop default, which the zero-cordis package exposes the same way it exposes `maxLines`; `data-highlight-pending` marks a queued pass so tests and the stress harness can wait for the steady state instead of guessing frames. `maxHighlightChars={Infinity}` remains available to a caller that wants the old behavior.
- **Capped blocks tokenize and draw only their rows** ([ReadBlock.tsx](../../../../packages/client/ui-primitives/src/ReadBlock.tsx), [terminal-card-model.ts](../../../../packages/client/ui-tool/src/client/tool/models/terminal-card-model.ts)): `ReadBlock` highlights the head and tail rows it draws and the whole window only once the reader expands it, so a windowed read costs its visible rows instead of the file's returned lines. The copy control still writes the whole window, because copying is a string join and not a render. The chat row's terminal body drops `maxLines={Infinity}` for `CHAT_TERMINAL_BODY_MAX_LINES` (200), which keeps the card's own head/tail split and expand control in front of a log instead of building every row of it when the row opens; the details panel remains the one-call full-height surface.
- **KaTeX loads on first use** ([katex.tsx](../../../../packages/client/ui-primitives/src/markdown/katex.tsx)): `MathNode` renders a TeX node, a dynamic `import('katex')` (with `katex/dist/katex.min.css`) starts on the first math node, and the node re-renders through the same `renderTexToReact` path once the import lands. This is the lazy-grammar pattern `highlight.ts` already uses for read-card languages, applied to the largest client dependency. The DOM after the upgrade is byte-identical to the previous eager path, which the pinned `tests/fixtures/markdown-dom` math fixtures still enforce.

## Alternatives considered

**Highlight small fences inside the commit and schedule only the large ones.** Keeps a zero-flash first paint for a short snippet, but the measured 50-fence reply is 50 *small* fences: the aggregate stays one long commit, which is the cost worth removing. Deferring everything makes the per-fence unit the scheduling unit.

**Highlight every fence regardless of size, just in idle slices.** An idle callback still runs to completion, so a 20,000-line fence would block a later frame for the same second it blocked the settle commit. The size cap removes that work instead of moving it.

**Keep KaTeX in the boot chunk and accept the cost.** It is the single largest client dependency and most sessions never render math; the vendor chunk already isolates it from application code, so deferring the fetch needed only the import to become dynamic.

**Import KaTeX lazily but keep its stylesheet static.** Splits one on-demand feature across an eager asset and a lazy one: every session would still fetch the stylesheet, and the sheet would arrive before the markup it styles only by accident of ordering.

## Consequences

Measured with the committed harness on the reference machine (jsdom): the 20,000-line fence settle commit drops from 2,772 ms to 170 ms — the remainder is the markdown parse plus the plain `<pre>` insert — and that fence no longer highlights at all; the 50-fence settle commit drops from 257 ms to 27 ms while the same total tokenizing work spreads over idle slices; a 600-line fence commits in 8 ms and is highlighted 120 ms later. A transcript without math never downloads the engine or its stylesheet, and a message with math shows its TeX source for the frames before the import lands. Two user-visible consequences are accepted: a fence's colors arrive a frame or two after its text, and a fence past the highlight cap is plain for its whole life. The pinned markdown DOM fixtures still match, so no settled markup changed; the browser math scenario already polls for `.katex`.

Two costs stay open deliberately. `TerminalBlock` still parses ANSI over its whole output before applying its cap (48 ms for 100,000 lines), because the cap's line arithmetic and the empty-output check both read the parsed lines; bounding that parse needs a raw-text line split ahead of the ANSI pass. And an expanded terminal or read card renders everything the reader asked for, which is a deliberate user-action cost rather than a default one.
