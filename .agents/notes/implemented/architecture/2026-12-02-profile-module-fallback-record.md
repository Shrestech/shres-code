# Agent Note: The profile module fallback records each completed walk

Status: implemented

## Problem

Every launch re-derived the flat module fallback `$SHRES_HOME/profiles/node_modules`: a breadth-first walk over the installation's resolvable dependency closure that read and parsed every dependency manifest synchronously and then checked every link. The work is identical between launches that change nothing — a launch measured 42–75 ms of synchronous filesystem work before the composition even started — while an unchanged installation needs no filesystem writes at all.

## Decision

[healProfilesModuleFallback](../../../../packages/boot/app-boot/src/profile.ts) records a completed walk in `profiles/node_modules/.shres-module-fallback.json`: the install anchor, the anchored manifest's version, every manifest the walk read with the size and modification time it read it at, and every link it installed with the directory it points at. A later launch reads that record, confirms the anchor and version are unchanged, stats each recorded manifest, and resolves each link; if all of them still hold, the walk is skipped. The record is written by atomic rename, so an interrupted write leaves the previous record or none, never a torn one.

The record decides nothing else. It never skips a link check — the links are the artifact the walk maintains — and it never repairs links; it only proves the previous walk's result is still valid. Manifests keep the walk's existing failure and skip behavior: a declared-but-uninstalled dependency is skipped, whether the walk runs because a manifest changed or because the record is absent.

## Alternatives considered

**Hash the manifests instead of statting them.** A content digest is exact and would not depend on modification times, but computing it requires reading and hashing the same 300-odd files the walk already reads, which is the cost being removed.

**Record only the anchor's version and mtime.** An install that adds, removes, or moves a dependency rewrites no anchor manifest; the record would then describe an installation that no longer exists and the stale link set would persist silently.

**Validate the record once and trust it for the process lifetime.** A launch is one process; the walk is entered once per launch, so there is no second lookup to amortize.

## Consequences

A launch over an unchanged installation does the recorded checks — one read, one stat per manifest, and one link resolution per entry — instead of a full closure walk: about 14 ms against 42–75 ms on the development project. Any difference falls back to the complete walk, so installs, upgrades, moved installations, deleted manifests, and retargeted links all converge to the same result as before. The record assumes size and modification-time identity implies content identity, which the version guard backstops for installs whose archive restored the original timestamps. A partially removed installation whose manifests all survive re-walks on the first link mismatch.
