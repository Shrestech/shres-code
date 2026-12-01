# Agent Note: Step-scoped Location cells at Conversation boundaries

Status: implemented

## Problem

The Assembler resolved one immutable Location per event seq, and a Turn or Step boundary rewrote the whole owning Turn. A new TurnLocation object changes the Turn reference embedded in every Step Location, so every seq of a Turn reported a changed Location at every boundary. Each boundary therefore copied every Match of the Turn (`refreshMatchLocations`), replayed every non-`project` Context, and rebuilt every view Node in the Turn, while the index itself visited every seq of the Turn to discover the changes. A step closing cost work proportional to the events already streamed in that Turn, and a long multi-step Run Code turn multiplied that by the number of Steps: O(steps × events-in-turn) per Turn.

A settled Assistant paid the same cost twice over. Every rebuild re-derived its Node from the final `assistant/message` event, so each boundary handed `AssistantMarkdown` a new block array and defeated its memo even though nothing in that Step had changed.

## Decision

Locations are resolved per Turn/Step cell instead of per event seq. Every event whose coordinates name the same Turn and Step shares one cell; a cell holds the current immutable Location and a stable key. The index keeps a cell per Turn (`turn:<n>`) and per Step (`step:<n>:<m>`), so one resolved Location value serves every event of that Step and a boundary publishes a Location only when that cell's own semantics changed.

A Turn cell follows its complete TurnLocation, so a reader of Turn-located events observes Step membership. A Step cell follows its own StepLocation and the owning Turn's lifecycle (`start`, `end`, `status`); it does not follow sibling Step membership, which belongs to the Turn cell. Closing a Step therefore republishes that Step's cell, starting a Step republishes the Turn cell, and closing a Turn republishes all of its cells because every Step Location embeds the Turn's lifecycle facts.

The narrowing is part of the type, not only of the index: a Step-located Location's Turn is `StepTurnLocation`, which omits `steps`, so reading membership off a Step cell fails to compile rather than silently reading a Step list that cell never republishes. `TurnLocation` extends it with the Step list, and the three built-ins that need membership (`turn-tail`, `turn-error`, `turn-max-tokens`) read it through `turnLocation()`, which resolves a Turn-anchored start Match or, for a window that begins mid-Turn, the first Turn-located Match the window still holds. `TurnTailOwnerProps.turn` carries the same narrowed type, because a tail Node may be located at a Step.

`ConversationLocationIndex.appendBoundary` recomputes exactly those cells and returns the changed set — the boundary's own cell, its Turn cell, and all cells of the Turn when the Turn's lifecycle moved. It no longer scans the Turn's seqs, and it keeps the previous `ConversationTimelineSnapshot` reference when neither the TurnLocation nor the Turn order changed, so an unchanged timeline no longer reaches view builders on every boundary. `rebuild` (history prepend) returns changed cells from the same comparison; `reset` replaces the window from a cleared index for open, resync, and gap repair.

The Assembler indexes Matches by cell. Each Context records the Match positions of every cell its Matches occupy, next to one `contextsByCell` entry per (cell, Context), so a boundary republishes only the Matches of the changed cells and collects only their Contexts. Unchanged Matches keep their object identity; the Match objects of a changed cell are replaced in place with the cell's current Location, and a Context reads the same Match objects across unrelated Step and Turn boundaries.

Contexts outside the changed cells are not touched: their State, Location data, and materialized view Node keep identity, and `Definition.buildViewNode` does not run for them. A projected Definition in a changed cell rebuilds its Location data and Node without replaying State; a replaying Definition in a changed cell folds its Matches again from the unique start, still in ascending log `seq`.

The built-in Assistant Definition caches the settled Node in State when it accepts the final `assistant/message` event, so a later projection rebuild reuses the same Node and block array. Turn Tail, Turn Error, Turn Max Tokens, and Model Retry declare `locationUpdates: 'project'`, because their reducers read only event data and their Locations are consumed while building; Turn Tail reads the accepted `turn/end` Match from State instead of rescanning its Matches. Tool keeps the default replay because Code Dispatch children derive Turn and Step coordinates from Match Locations.

## Alternatives considered

**Keep one Location per seq and diff by content.** Rejected: the resolved Location embeds the TurnLocation object, so any Step-membership change rewrote every Step's Location for every seq and forced per-seq diffing to rediscover it.

**Make the TurnLocation object mutable and update it in place.** Rejected: Locations are read-only data handed to Definitions, and a retained copy would silently change under its reader; republishing a cell keeps the value immutable and the publication explicit.

**Give Step cells the whole TurnLocation including its Step list.** Rejected: every Step cell would follow every sibling Step, restoring the O(steps × events-in-turn) fan-out that the cells exist to remove.

**Let Definitions compare Locations themselves and skip rebuilds.** Rejected: rebuild decisions belong to the engine, and a Definition does not know which sibling Cells changed or which Matches share a Location.

**Resolve Match Locations lazily through the cell.** Rejected as the first step: an accessor per Match adds a property shape and a hidden indirection to the public `ConversationMatch` contract for the same bounded per-Step work; explicit republication keeps `location` a plain read-only field.

**Project every built-in Definition.** Rejected: Tool State derives Turn and Step coordinates from Locations during fold, so projecting it would freeze stale coordinates. `locationUpdates` stays a per-Definition statement about its reducers.

## Consequences

Boundary work follows the closing Step: the Assembler touches the Step's own Matches and Contexts plus the Turn-scoped ones, and Turn closure stays a once-per-Turn whole-Turn refresh. A long Turn of many Steps no longer multiplies earlier Steps' Matches, replays, and Node builds by the Step count.

Match publication is narrower than before: a new sibling Step does not republish earlier Steps' Locations, so a Definition that reads Turn Step membership from a Step-located Match observes it at that Step's next change, while a Turn-located Match observes it immediately. That asymmetry is recorded on `ConversationLocation`.

Per-event Location objects are gone; a cell carries one Location value shared by its events. The index keeps one cell per Turn and Step, the Assembler keeps one Match-position list per (Context, cell), and history prepend reindexes a Context's cells once because a merge can insert Matches at any position.

Verification: `conversation-assembler.client.spec.ts` pins that a Turn of 20 Steps with 40 deltas each keeps Node builds at or below two per Step, retains a settled Step's Node until its Turn closes, replays no sibling Step when another Step starts, refreshes every Step cell of a closed Turn, and retains Match identity for cells a sibling boundary did not change. `conversation-node-definitions.client.spec.ts` pins that a settled Assistant keeps its block array and final Node across a Step-close projection. The [Conversation Node assembly decision](2026-08-09-client-conversation-node-assembly.md) owns the surrounding engine contract and is extended here without changing its replay, prepend, Reader, or `project` semantics; the [long-chat performance decision](2026-11-08-desktop-long-chat-performance.md) owns the projection and window bounds this change builds on.
