# Agent Note: Desktop performance lane

Status: implemented

## Problem

Every performance number the repository owns measures the browser composition: [complex-history.perf.ts](../../../../apps/web/tests/complex-history.perf.ts) drives 500-turn history and 1,000 sessions through Playwright against a Vite-built frontend, and [reasoning-chunks.stress.ts](../../../../apps/web/stress-tests/reasoning-chunks.stress.ts) paces 100,000 reasoning chunks through a real Chromium. The Electron shell had no timing at all: [smoke-runtime.ts](../../../../apps/desktop/scripts/smoke-runtime.ts) boots the host child from Node with no window, and the [desktop workflow](../../../../.github/workflows/desktop.yml) only runs unit tests plus that smoke. Nothing measured how long the desktop application takes to reach a usable UI, what its renderer costs while streaming, or how a backgrounded window changes either — the questions a desktop shell exists to answer differently from a web page.

## Decision

`apps/desktop/tests/desktop.perf.ts`, run through `vitest.desktop.perf.config.ts` and the root `test:desktop:perf` script, launches the built shell with Playwright's `_electron` launcher against a disposable `$SHRES_HOME` and prints one `DESKTOP_PERF_RESULT` JSON record per scenario. It asserts structure only (the storm completed, sessions restored, fixtures did not shrink) and never a duration.

Deterministic load arrives two keyless ways:

- **The client fixture transport.** `packages/client/connection` swaps its whole API client for an in-browser fake host when the page URL carries `?fixture`; `window.__fxTiming.startReasoningChunkStorm` then paces reasoning deltas through the same renderer the production transport feeds. The shell always loads `shres-app://app/index.html`, so the lane appends the query through the main process (`BrowserWindow.loadURL`), which also keeps the boot graph, the modules, and every plugin real.
- **The fixture's scripted history** (`fx-alpha`, 75 pageable turns, plus its child session) for the switch-back: expand to the full history with `Load earlier`, open the child, then reopen the long session and time the restore.

Start phases still measure real work: the Electron main process, the host child over its framed pipes, and the client boot that fetches the boot graph and every plugin bundle through `shres-app://`. The lane measures four things:

| Scenario | Reported |
| --- | --- |
| Cold and warm start | launch, first window, host ready (application document commit), document load, settled client boot, first-contentful-paint; V8 script compile and run totals from CDP `Tracing` on a warm reload |
| Foreground storm | 20,000 chunks at 128 per 16 ms: lines/s, long tasks over 50 ms (count, total, max, p95), heartbeat lateness, page errors |
| Hidden storm | the same pacing with the window minimized: the same numbers plus `document.visibilityState` |
| History restore | the fixture's 75-turn history expanded through `Load earlier`, a click on the sibling session row, and the time to reopen the expanded history, with a flag reporting whether the click actually moved the conversation |

## Alternatives considered

**Reuse the web lanes' Vite/Chromium scaffold and open `shres-app://` in Playwright's Chromium.** Playwright's bundled Chromium cannot negotiate a custom scheme registered by Electron's `protocol.handle`, so the shell's own composition, IPC surface, and transport would all be simulated.

**Drive the storm through the real host transport with a mock LLM server.** The api-proxy frame queue (`DEFAULT_EVENT_QUEUE_MAX_FRAMES` = 4,096, `DEFAULT_EVENT_QUEUE_MAX_BYTES` = 2 MiB) only closes under a real host-to-client backlog, so this is the only way to measure the overflow close. It needs a streamable mock provider mounted in the desktop profile and a keyless credential path through `llm-deepseek`; the lane instead reports the overflow and reconnect counters it observes and records that the fixture transport cannot produce them (see Deferred).

**Add a fixture flag to the shell.** An env-var app-URL override in `apps/desktop/src/main.ts` would make the fixture reachable without `app.evaluate`, but it adds a production switch that exists for one lane. Reloading through the main process needs no product change.

**Assert timing budgets like the stress lane's 250 ms.** A desktop shell's cold start depends on the machine's disk, signing state, and window server; a budget would gate CI on hardware it does not control. The lane reports and compares, as the web perf lane does.

## Consequences

A desktop regression now has a number to move: start phases, stream cost, and history restore are comparable across commits on one machine.

The lane costs wall clock: each scenario launches Electron, the generated development project is rebuilt per run, and the storms pace in real time. It therefore stays out of `pnpm run test`, out of every CI workflow, and out of the coverage gate.

Two environment facts the lane must own, both now recorded in `apps/desktop/README.md`: the child environment strips every inherited `ELECTRON_*` variable (an ambient `ELECTRON_RUN_AS_NODE=1` turns the Electron binary into plain Node and the launch dies before a window exists), and the generated development project must live inside `apps/desktop/.desktop-build/` so that plugin rows declared beyond the hoisted link set resolve through the ordinary parent-directory `node_modules` walk.

The fixture transport produces frames inside the renderer, so the hidden-window scenario measures renderer cost only and cannot prove the host pipe's overflow behavior. Hiding the window also does not flip `document.visibilityState` in this Electron build: the first baseline measured `isVisible()` false with `document.visibilityState` still `visible` and lines per second unchanged, so the lane reports both facts instead of assuming a throttled run.

## Deferred

A host-side storm: a mock streaming provider mounted in the desktop profile would exercise the api-proxy queue close and the client reconnect machine end to end, which is the one number this lane reports without being able to provoke.

A seeded 500-turn session on the real host path. Seeding works (`session-persistence-jsonl` lists the log), but the Web sidebar search matches titles inside known workspaces only, and the desktop window has no workspace picker a test can drive (`directory-picker-native` opens a native dialog). That variant needs a workspace-selection seam first.
