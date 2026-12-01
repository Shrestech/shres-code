# Agent Note: Desktop performance lane

Status: implemented

## Problem

Every performance number the repository owns measures the browser composition: [complex-history.perf.ts](../../../../apps/web/tests/complex-history.perf.ts) drives 500-turn history and 1,000 sessions through Playwright against a Vite-built frontend, and [reasoning-chunks.stress.ts](../../../../apps/web/stress-tests/reasoning-chunks.stress.ts) paces 100,000 reasoning chunks through a real Chromium. The Electron shell had no timing at all: [smoke-runtime.ts](../../../../apps/desktop/scripts/smoke-runtime.ts) boots the host child from Node with no window, and the [desktop workflow](../../../../.github/workflows/desktop.yml) only runs unit tests plus that smoke. Nothing measured how long the desktop application takes to reach a usable UI, what its renderer costs while streaming, or how a backgrounded window changes either — the questions a desktop shell exists to answer differently from a web page.

## Decision

\`apps/desktop/tests/desktop.perf.ts\`, run through \`vitest.desktop.perf.config.ts\` and the root \`test:desktop:perf\` script, launches the built shell with Playwright's \`_electron\` launcher against a disposable \`$SHRES_HOME\` and prints one \`DESKTOP_PERF_RESULT\` JSON record per scenario. It asserts structure only and never a duration: each storm reports the producer's own emitted count and must render its closing marker, the projection storm must keep the sidebar virtualized, and the restore scenario must still load 24 turns, expand to the fixture's 75, move the conversation away, and restore it.

Load arrives keyless through the client fixture transport. \`packages/client/connection\` swaps its whole API client for an in-browser fake host when the page URL carries \`?fixture\`; \`window.__fxTiming\` then drives the producers. The shell always loads \`shres-app://app/index.html\`, so the lane appends the query through the main process (\`BrowserWindow.loadURL\`), which keeps the boot graph, the modules, and every plugin real.

The fixture carries four producers on that backdoor, the same one the web stress lane uses:

- \`startReasoningChunkStorm\` paces reasoning deltas into one session, foreground or not.
- \`fixtureSessions=N\` lists N untitled bulk sessions under the fixture Workspace, so a sidebar can be mounted at 1,000 rows.
- \`startAgenticTurnStorm\` opens one turn whose steps each close with a bash tool round, and records each step's own close time.
- A mux-frame counter in the fixture's stream tap reports the frames the client actually consumed, so frames per second is a delivery rate rather than a production rate.

Start phases still measure real work: the Electron main process, the host child over its framed pipes, and the client boot that fetches the boot graph and every plugin bundle through \`shres-app://\`. Everything else runs on the fixture, which replaces the HTTP client outright: no scenario exercises \`readFetchStream\`, the \`WebApiClient\` NDJSON body, its framing, or the api-proxy queue, so a change on that wire remains outside this lane's reach.

| Scenario | Reported |
| --- | --- |
| Cold and warm start | launch, first window, host ready (application document commit), document load, settled client boot, first-contentful-paint; V8 script compile and run totals from CDP \`Tracing\` on a warm reload |
| Foreground storm | 20,000 chunks at 128 per 16 ms: lines/s against the pacing cap, long tasks over 50 ms (count, total, max, p95), heartbeat lateness, page errors |
| Hidden storm | the same pacing with the window hidden, fewer chunks: the same numbers plus the window's own state and \`document.visibilityState\` |
| History restore | the fixture's 24-of-75-turn history expanded through \`Load earlier\`, a switch to a fresh session, and the time to reopen the long session, with the loaded turn counts asserted on both sides |
| Projection storm under a sidebar | 1,000 sessions listed (\`?fixture&fixtureSessions=1000\`) while one **non-current** session streams ~40,000 frames over 10 s and the open session stays idle: CDP \`ScriptDuration\`/\`TaskDuration\` deltas, delivered mux frames per second, long tasks, JS heap start/end. The sidebar virtualizes, so the record prices the background projection fold and the list model, not row rendering, and the rendered-row count is asserted below the session count to keep that true |
| Agentic turn | one turn of 60 steps × 200 reasoning chunks with a bash tool round closing every step: total script/task time, one fixture-recorded wall time per step, CDP script samples taken when a poll observes closed steps (a sample may cover several steps), long tasks, heap growth |

## Alternatives considered

**Reuse the web lanes' Vite/Chromium scaffold and open \`shres-app://\` in Playwright's Chromium.** Playwright's bundled Chromium cannot negotiate a custom scheme registered by Electron's \`protocol.handle\`, so the shell's own composition, IPC surface, and transport would all be simulated.

**Drive the storm through the real host transport with a mock LLM server.** The api-proxy frame queue (\`DEFAULT_EVENT_QUEUE_MAX_FRAMES\` = 4,096, \`DEFAULT_EVENT_QUEUE_MAX_BYTES\` = 2 MiB) only closes under a real host-to-client backlog, so this is the only way to measure the overflow close. It needs a streamable mock provider mounted in the desktop profile and a keyless credential path through \`llm-deepseek\`; the lane reports both facts as \`null\` so no reader mistakes a zero for a healthy pipe (see Deferred).

**Add a fixture flag to the shell.** An env-var app-URL override in \`apps/desktop/src/main.ts\` would make the fixture reachable without \`app.evaluate\`, but it adds a production switch that exists for one lane. Reloading through the main process needs no product change.

**Assert timing budgets like the stress lane's 250 ms.** A desktop shell's cold start depends on the machine's disk, signing state, and window server; a budget would gate CI on hardware it does not control. The lane reports and compares, as the web perf lane does.

## Consequences

A desktop regression has a number to move: start phases, stream cost, projection cost, and history restore are comparable across commits on one machine.

The lane costs wall clock: each scenario launches Electron, the generated development project is rebuilt per run, and the storms pace in real time. It therefore stays out of \`pnpm run test\`, out of every CI workflow, and out of the coverage gate.

Two environment facts the lane must own, both recorded in \`apps/desktop/README.md\`: the child environment strips every inherited \`ELECTRON_*\` variable (an ambient \`ELECTRON_RUN_AS_NODE=1\` turns the Electron binary into plain Node and the launch dies before a window exists), and the generated development project must live inside \`apps/desktop/.desktop-build/\` so that plugin rows declared beyond the hoisted link set resolve through the ordinary parent-directory \`node_modules\` walk.

The fixture transport produces frames inside the renderer, so the hidden-window scenario measures renderer cost only and cannot prove the host pipe's overflow behavior. Hiding the window also leaves \`document.visibilityState\` at \`visible\` in this Electron build: measured \`isVisible()\` false with the rate unchanged, and the probed CDP commands (\`Emulation.setPageVisibilityState\`, \`Emulation.setVisibilityOverride\`, \`Emulation.setFocusEmulationEnabled\`) do not change that state, so the lane reports both facts instead of assuming a throttled run.

The fixture cannot acknowledge the first-run notice (its settings writes are rejected), so the notice keeps a full-window mask and leaves \`#root\` inert on every fixture load; the lane hides that one notice and drops the inert flag, as the web stress lane hides the fixture overlay.

## How the numbers are bounded

Storm rates are capped by the fixture's own pacing (8,000 chunks/s in the foreground storm, recorded as \`pacingLinesPerSecond\`), because the fixture pumps with renderer timers: a rate below the cap means the page's timers or main thread fell behind, not that frames were dropped. Every phase time includes harness overhead — Playwright actionability, a 50–100 ms poll between state reads, and one CDP round trip per sample — so the numbers compare runs, not absolute user-visible latency.

The agentic record keeps two kinds of per-step fact because one cannot substitute for the other: the fixture records one wall time per closed step (exact, and one entry per step regardless of how a consumer polls), while the CDP script samples are taken when a poll observes closed steps and therefore carry a \`steps\` count. A sample covering several steps is normal; the record never divides a sample's script time across the steps it happened to span, and the sampled total is reported separately from the run's total script time.

## One sample run on the development host

macOS arm64, Electron 44.4.0, Node 26.5.0. Repeat runs on one host spread by a few percent, so read these as one sample:

| Scenario | Numbers |
| --- | --- |
| Cold start | launch 675.2 ms, host ready 2,059.8 ms, document load 2,395.4 ms, settled client boot 2,438.7 ms, first-contentful-paint 276 ms |
| Warm start | launch 334.5 ms, host ready 1,100.4 ms, document load 1,319.7 ms, settled client boot 1,351.4 ms, first-contentful-paint 220 ms |
| Warm reload compilation | V8 compile 0.52 ms over 52 events, V8 run 110.9 ms over 332 events, reload to settled 189.4 ms |
| Foreground storm | 20,000 chunks at 7,683.5 lines/s against the 8,000/s cap, long tasks 0 |
| Hidden storm | 6,400 chunks at 7,632.4 lines/s, long tasks 0 — window `isVisible()` false, `document.visibilityState` still `visible` |
| History restore | 24 loaded turns, expanded to 75 in 617.2 ms, switched away, reopened in 297.7 ms with the expanded window intact |
| Projection storm under a sidebar | 1,000 sessions (7 rows in the document), 40,006 frames in 10,037.1 ms (3,985.8 frames/s): script 91.7 ms of 600.3 ms task time (15.3 %), layout 1.1 ms, style recalculation 101.6 ms, heap 29.6 → 34.8 MB, long tasks 0 |
| Agentic turn | 12,000 chunks in 10,396.4 ms (1,154.2 chunks/s): script 1,461.7 ms, task 3,061.1 ms, layout 157.5 ms, style recalculation 140.9 ms, heap 29.1 → 39.1 MB, long tasks 0; the fixture recorded 60 step wall times of 164.1–178.1 ms (mean 172.8), and the CDP samples covered all 60 steps in 60 observations |

## Deferred

A host-side storm: a mock streaming provider mounted in the desktop profile would exercise the api-proxy queue close and the client reconnect machine end to end, which is the one number this lane reports without being able to provoke.

A seeded 500-turn session on the real host path. Seeding works (\`session-persistence-jsonl\` lists the log), but the Web sidebar search matches titles inside known workspaces only, and the desktop window has no workspace picker a test can drive (\`directory-picker-native\` opens a native dialog). That variant needs a workspace-selection seam first.
