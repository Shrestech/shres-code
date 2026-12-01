# Agent Note: Session list projection stays identity-stable

Status: implemented

## Problem

Every `session/projection` frame for any session marks the session manager dirty. The desktop client has on the order of a thousand sessions, and a live turn emits title, token, timing, and teammate projections continuously. Each publication rebuilt every row: `projectList` allocated a new ids array and a new summary per session, the sidebar subscribed to the whole list, and the workspace list re-projected on the same notification. The renderer stayed busy while the host and the main process were idle.

A losing seq allocated that work when the store accepted the frame. Catalog and job records were rebuilt with `Object.fromEntries` on every snapshot, and the entry-cache prune scanned the live rows once per cached id.

## Decision

A winning `session/projection` calls `markFrameDirty`. The list store publishes at most once per animation frame. A hidden document, or a host without `requestAnimationFrame`, publishes on a microtask. A pending animation frame flushes when the document becomes hidden, and a timeout publishes it if the frame callback never runs, so publication cannot stay scheduled on a frame that will not run. A seq that does not win does not mark the manager. `getListSnapshot()` rebuilds in the turn the frame arrives, so a same-tick read sees the new values; store subscribers hear the frame. A successful rename settles the title projection for `useProjection` readers in that turn and publishes the list row on this frame channel.

`projectList` reuses a `SessionSummary` while its list fields match, reuses the ids array while the sequence matches, and skips `list.set` when that projection is unchanged. Catalog and job records keep their identities while every source value is the same object. The entry cache drops absent ids through a set. `SessionSummary.runningDescendantCount` is recomputed only when running, parent, or origin changes, and the list store sets it on every published summary, including zero.

`WorkspaceRuntime` skips its list publication when items, archive membership, pull state, phase, error, baseline readiness, and the recent workspace id are unchanged.

The sidebar selects a structure snapshot that ignores title and projection values, through the list hook's equality. Each visible row selects its own summary the same way and renders a new display node when the visible fields differ. Search includes titles in that comparison. The conversation header reads `runningDescendantCount` from the summary and treats absence as zero. The subagent catalog keeps its previous view while the catalog record and the touched rows' title, display title, running, parent, origin, running descendant count, timing, and token values are unchanged. The catalog's subtree-size chip counts lineage from the list mirror; the summary publishes the running total.

## Alternatives considered

**Disable Electron `backgroundThrottling`.** That changes timer behavior for the whole renderer. It does not stop a visible window from rebuilding every row on each projection, which is the idle-CPU path this note addresses.

**Drop entry memoization.** A wire refresh would mint a new object for every row. The [preset identity note](../bug-fix/2026-08-10-session-row-identity-covers-the-preset.md) keeps the field comparison, including `agentPreset`, because that is what makes a preset switch visible.

**Put a required structure revision on `SessionListState`.** List fixtures construct that type directly. The structure comparison lives in the sidebar selector, which returns the previous list object when membership and structure fields match.

**Publish only some projection keys on the summary.** The runtime README states that the whole projection map is on the summary so list consumers do not open a per-session subscription. Row display compares the visible fields and leaves the map in place. `projectionValues` stays a reference comparison, not a deep one.

## Consequences

A projection storm on one session replaces that session's summary and, in a window with animation frames, publishes the list once per frame. A hidden window publishes each coalesced batch on a microtask instead of waiting for an animation frame. Other summaries, the ids array, and unchanged catalog and job records keep their identities. The sidebar body does not re-render for a title or projection that leaves structure fields alone; the affected row does. Relative times on quiet rows refresh when the browser body next renders. Off-screen sessions accept projection frames into the per-session store. A listed session whose projection changes the summary does not re-render a row whose display fields are unchanged. A title change on a catalog row updates that catalog.

In Node, where `requestAnimationFrame` is absent, each awaited turn publishes once. A synchronous burst collapses to one publication.

## Testing

`session-list-identity.client.spec.ts` asserts summary and ids identity, a losing seq, one publication per stubbed animation frame, job-record identity, descendant counts, and a workspace list that does not republish on a title change. A 1,000-session storm of 50 title frames on the previous projection published 50 times, replaced 50,000 summaries, and took 537.4 ms, and it kept neither the ids array nor a neighbor summary. The shipped microtask fallback published 50 times, replaced 50 summaries, and took 64.9 ms, and it kept the ids array and the neighbor. With `requestAnimationFrame` stubbed, that storm scheduled one frame, published once, replaced one summary, and took 1.1 ms. The Playwright 1,000-session lane in `apps/web/tests/complex-history.perf.ts` was not re-run.

## Related

The [preset identity note](../bug-fix/2026-08-10-session-row-identity-covers-the-preset.md) owns the entry-cache field list. The [web client architecture note](2026-07-19-gui-web-client-architecture.md) owns the notifier channels this decision uses.
