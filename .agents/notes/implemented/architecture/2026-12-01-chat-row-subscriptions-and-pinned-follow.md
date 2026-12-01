# Agent Note: Chat rows subscribe per row, and pinned follow runs once per frame

Status: implemented

## Problem

Two paths in the chat view made every mounted row pay for one row's change, which is the cost the [long-chat performance decision](2026-11-08-desktop-long-chat-performance.md) exists to keep off the streaming path.

`AssistantMarkdown` subscribed to the whole expanded-row record (`state.expanded`) so each Think row could read its own flag. Any reasoning toggle therefore replaced the snapshot for every mounted assistant body, and each of those bodies re-rendered its markdown blocks, reasoning summaries, and image galleries to change one row's disclosure.

While the reader was pinned to the bottom, the virtualizer's `onChange` and the column `ResizeObserver` each ran a complete bottom-follow in the same frame: two `scrollHeight` reads (each a forced layout while streaming) and two `scrollTop` writes for one layout, with the observer's arm reading `scrollTop` back after writing it.

## Decision

- Each reasoning block renders through `ReasoningEntry` in [AssistantMarkdown.tsx](../../../../packages/client/ui-conversation/src/client/chat/AssistantMarkdown.tsx), which subscribes to `state.expanded[rowKey] === true` for its own key and writes through the same `setExpanded` action. A toggle re-renders the row that owns the flag; the rest of the transcript keeps its committed elements.
- [ChatView.tsx](../../../../packages/client/ui-conversation/src/client/chat/ChatView.tsx) gives both layout owners one entry point, `requestFollowRef`. The frame's first request performs the `scrollHeight` read and the `scrollTop` write, so that frame paints at the floor. A later request in the same `FOLLOW_FRAME_MS` window means the content grew after that write — the measurement pass routinely lands after the observer's — and is not dropped: it schedules **one** trailing follow for the next animation frame, which re-reads the height and writes only when the content moved. Every frame therefore ends pinned, including the last growth of a stream, without the second read-and-write the duplicate follows used to cost. User gestures and open/restore paths keep calling `toBottom`/`restoreSavedPosition` directly, because those are one deliberate write rather than a stream of layout corrections.
- Tool-call selection moved into the seat that owns the call. `ChatNodeSeat` receives the same store handle the view uses (as it already received `useSession`), derives the set of call ids its node renders — root plus every nested subcall — and reads `state.selection` through it, so the owner share carries an id only for the seat whose rows contain it; [ChatView.tsx](../../../../packages/client/ui-conversation/src/client/chat/ChatView.tsx) no longer selects the id or passes it down. A selection change re-renders the seat that loses the id and the seat that gains it, not every mounted row. This follows the same reading ladder as the view: the parent's knowledge reaches the seat as owner props, and the seat subscribes to the store its own entry declared rather than a second channel, a mirrored copy, or a change to `ChatNodeOwnerProps`.

## Alternatives considered

**Defer every pinned follow to `requestAnimationFrame`.** A follow requested from the observer callback would then run at the start of the next frame, so a streaming bottom would paint one frame of growth unpinned and then jump — the jitter the follow exists to prevent. Only the *correction* for a same-frame size change is deferred; the frame's own growth is written by the leading request.

**Skip same-frame requests outright.** The cheapest shape, and wrong: the virtualizer's measurement pass lands after the observer's pin, so the height it reports was dropped, `atBottomRef` stayed true, no scroll event followed, and the view sat short of the floor for the rest of the turn — the failure mode a display faster than the window (two frames inside 16 ms) hits on every other frame. A height-equal test cannot replace the trailing follow either: it still reads `scrollHeight` per request, which is the read the coalescing exists to avoid.

**Keep one follow in the virtualizer only, or in the observer only.** Neither owner sees every case: a measurement pass can end the virtual range before the host's non-virtual suffix floor, and the observer never fires for growth that leaves the observed boxes unchanged. Both keep their request; only the work is shared.

**Hold reasoning expansion in per-row local state.** Disclosure has to survive virtual remounts (the row leaves the DOM window), which is the job of the session-scoped viewing store.

## Consequences

Two layout notifications inside one frame now run one follow instead of two. The harness in [chat-view.client.spec.tsx](../../../../packages/client/ui-conversation/tests/chat-view.client.spec.tsx) counts the follows (two same-frame notifications: two before, one after) while it keeps pinning the resulting `scrollTop` for both the observer and the reader-scroll ledger.

Browser-lane numbers for the row-subscription change stay with the [long-chat performance decision](2026-11-08-desktop-long-chat-performance.md), whose keyless reasoning-chunk stress lane and long-history benchmarks are the assembled-surface evidence; a per-row subscription is asserted through behavior, not render counts.

Selection is now per seat, so the chat view holds no cross-row subscription: the seat's call-id set is rebuilt from its own Node (`[node]`), which covers the running → settled lifecycle swap under the same `callId`, and a seat that mounts later — a virtualized remount, a call that just entered the window — reads the current selection on mount. Nested subcalls are in the set, so selecting one marks the leaf row and nothing above it. [tool-call-tree.client.spec.tsx](../../../../packages/client/ui-tool/tests/tool-call-tree.client.spec.tsx) and [chat-view.client.spec.tsx](../../../../packages/client/ui-conversation/tests/chat-view.client.spec.tsx) pin the two halves: the renderer marks only the selected call, and the seat hands an id to exactly one node.

The shared follow window is a fixed scheduling heuristic (`FOLLOW_FRAME_MS = 16`), not a deployment setting: it exists so that one frame's two layout owners agree on what "this frame" means.
