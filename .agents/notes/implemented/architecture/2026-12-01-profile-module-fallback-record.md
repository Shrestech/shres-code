# Agent Note: The profile module fallback records each completed walk

Status: implemented

## Problem

Every launch re-derived the flat module fallback `$SHRES_HOME/profiles/node_modules`: a breadth-first walk over the installation's resolvable dependency closure that read and parsed every dependency manifest synchronously and then checked every link. The work is identical between launches that change nothing, while an unchanged installation needs no filesystem writes at all.

## Decision

[healProfilesModuleFallback](../../../../packages/boot/app-boot/src/profile.ts) records a completed walk in `profiles/node_modules/.shres-module-fallback.json`: the install anchor, the anchored manifest's version and identity, every manifest the walk read with its inode, size, and modification time, every dependency edge it resolved — including the declarations that resolved to nothing — and every link it installed with the directory it points at. The record is written by atomic rename, so an interrupted write leaves the previous record or none, and a replacement that fails removes its own temporary file.

A later launch recomputes the same facts and skips the walk only when all of them still hold: the anchor path and version, every manifest at the identity it was read at, every dependency edge resolving to the same directory from the same base (or still to nothing), and every link pointing where it was installed. The identity is taken *before* the anchor manifest is read, so a manifest swapped in between can only invalidate the record sooner, never validate content this walk did not parse. The record never repairs anything; it only proves the previous walk's result is still valid.

## Alternatives considered

**Hash the manifests instead of statting them.** A content digest is exact and would not depend on modification times, but computing it requires reading and hashing the same 300-odd files the walk already reads, which is the cost being removed.

**Trust the recorded manifests alone and re-resolve nothing.** A package that becomes installed later, or a nearer `node_modules` directory that starts answering a name, changes the closure without touching any recorded manifest — the record would keep links that no longer match the installation.

**Record the anchor's version and mtime only.** An install that adds, removes, or moves a dependency rewrites no anchor manifest; the record would then describe an installation that no longer exists.

**Validate the record once and trust it for the process lifetime.** A launch is one process; the walk is entered once per launch, so there is no second lookup to amortize.

## Consequences

The reuse check costs about 22 ms on a 645-package installation — 16 ms re-resolving every dependency edge, 5 ms statting every manifest, and the link checks — while the full walk it guards costs about 55 ms for the same installation, because it additionally reads and parses every manifest and installs every link. Re-resolution is what makes the record's promise true, and it dominates the reuse check; one `require` is created per declaring manifest rather than per edge for that reason. Any difference falls back to the complete walk, so installs, upgrades, moved installations, deleted manifests, replaced packages, retargeted links, and a dependency that starts or stops resolving all converge to the same result as a fresh installation. The record assumes a file's inode, size, and modification time identify its content, which the anchor's version guard backstops for installs whose archive restored the original timestamps.
