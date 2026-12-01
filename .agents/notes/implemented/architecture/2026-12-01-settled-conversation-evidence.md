# Agent Note: Settled Conversation evidence and bounded per-Context retention

Status: implemented

## Problem

A Definition Context kept one `ConversationMatch` for every Event it claimed, so a streamed Step left one Match per delta in the Assistant Context, in the Trajectory Assistant Context, and in the Turn Tail Context, which claimed deltas only to derive a closing anchor. None of that evidence was ever released: a Context's Matches lived until the staged Session moved, so a long Session retained every delta three times over on top of the raw window, and every history prepend or Turn-lifecycle move re-folded all of it.

The [long-chat performance decision](2026-11-08-desktop-long-chat-performance.md) bounded projection and publication work but explicitly kept the selected Session's assembled window growing. Per-Context evidence was the remaining unbounded part that no view ever reads once its Step has settled.

## Decision

A Definition may declare `settles(match)`. When it returns true, the engine keeps the State folded through that Match as a replay checkpoint and releases every Match between the start and that Match. The Context then retains its start Match plus the settled Match and anything after it, so a settled Step keeps constant evidence instead of one Match per delta.

Releasing evidence is only sound when the checkpointed State cannot be recomputed differently from the retained evidence, so the two mechanical preconditions are enforced where they can be seen instead of degrading silently. `ConversationEventRegistry.register` and `registerFallback` reject a Definition that declares `settles` without `locationUpdates: 'project'`, because a projected reducer may not derive State from Location facts; the Assembler keeps the one check only a running Context can answer, rejecting a settle whose `start` queried a predecessor Context through the Reader. Replay resumes from the checkpoint State and folds only later Matches; the released range can never receive new Matches, because a contiguous window can only prepend Events that precede a Context's start, and the engine already rejects those.

Releasing Matches also removes the Context from the Location cells those Matches occupied, so the cell index keeps no owner for evidence a Context no longer holds and a later boundary that republishes such a cell does not mark the settled Context dirty.

`ChatSnapshotBuilder` evidence is untouched: settlement releases Context evidence, not Nodes, Location data, or the raw window. A complete replacement (`replaceWindow`) still rebuilds every Context from the retained window, so a registry change re-folds the full stream and reproduces the same State.

The built-in Definitions settle where their evidence stops changing: the Chat Assistant on its append-surface `assistant/message`, the Trajectory Assistant on `step/end`, and Turn Tail on `turn/end`. Turn Tail no longer claims `assistant/chunk` or `assistant/message`: its closing anchor reads the Assistant Step data published for each Step, and the latest transcript-bearing sequence it needs for branch availability is folded into its own State, so a completed Turn retains start, tool, retry, and end evidence only.

A Turn Tail Context created by an update whose `turn/start` is still outside the loaded window has no State to fold that sequence into, so it reads the same fact from the Matches the window does hold. The published footer therefore does not depend on how much of the Turn the window covers: a mid-Turn window and the same window after prepending the Turn start report the same `branchUnavailable` and the same closing anchor, pinned by `conversation-node-definitions.client.spec.ts`.

Releasing evidence narrows what a predecessor exposes: `ConversationPreviousContext.matches` on a settled Context lists only the Matches it still holds, and a Reader consumer that interpreted individual predecessor Matches sees the settled tail of that list rather than the complete history.

## Alternatives considered

**Drop the raw Event window entries for settled Steps.** Rejected: `replaceWindow` (open, resync, gap repair, and registry changes) rebuilds every Context from that window, so dropping entries would make a registry change rebuild a Settled Step as if its deltas never existed — divergent State between two ingestion paths for the same log.

**Let each Definition keep its own compaction cache.** Rejected: every business would re-implement release timing, and the engine could no longer guarantee that a Context's Matches and State describe the same evidence.

**Infer settlement from Event types in the engine.** Rejected: which Match completes a business is Definition knowledge; a step end is not an Assistant settlement for every Definition, and the engine has no vocabulary for "this Match subsumes the previous ones".

**Keep Turn Tail matching every delta for its closing anchor.** Rejected: it duplicated the entire Assistant evidence set to compute one anchor. The anchor is a fact about the Step, so the Assistant publishes it as Step data and Turn Tail reads it without owning any delta.

**Release evidence on publication rather than settlement.** Rejected: publication cadence says when a Node materializes, not when State stops changing; a projected Definition still rebuilds from its full evidence between publications.

## Consequences

Per-Context retention now follows settled Steps rather than delta count: the 100k-delta Turn in `conversation-assembler.client.spec.ts` retains two Matches per Step, and a Turn Tail Context retains one Match per tool, retry, and boundary Event. Turn closure and prepend still replay every Context of the Turn once, but a settled Context replays from its checkpoint, which is O(1) instead of O(deltas).

The cost is a new Definition obligation: a `settles` hook that is wrong (declared on a Definition whose State depends on released Matches) produces a silently different State after a replay, and the two mechanical preconditions cannot catch it. The hook is therefore only for whole-value terminals, and the released range must sit behind a Match that already carries the complete value.

The staged Session still owns the loaded window, which grows with the selected conversation and is released when the stage moves; `Session.events`, the assembler's per-seq inputs, and the Location coordinates remain proportional to the Events the Session has loaded. This note bounds per-Context evidence, not the window, and it extends rather than supersedes the [long-chat performance decision](2026-11-08-desktop-long-chat-performance.md) and the [Conversation Node assembly decision](2026-08-09-client-conversation-node-assembly.md), whose replay, prepend, Reader, and `project` semantics are unchanged.
