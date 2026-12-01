# Agent Note: The desktop host child runs with a shell-owned compile cache

Status: implemented

## Problem

The Electron shell spawns the desktop host as a Node child under `ELECTRON_RUN_AS_NODE`, and that child starts with no V8 compile cache: every launch reparses and recompiles the composition's plugin graph from source. The cache directory is also a placement decision — Node's default location is a temporary directory shared across applications, which is neither owned by this installation nor stable across the runtime upgrades that happen beside it.

## Decision

[DesktopHostProcess](../../../../apps/desktop/src/host-process.ts) takes the shell's cache directory and passes it to the child as `NODE_COMPILE_CACHE`, Node's documented environment variable, replacing any value inherited from the launching environment. [main.ts](../../../../apps/desktop/src/main.ts) derives it as `host-compile-cache` inside `app.getPath('userData')` — the shell's own per-user state, so V8 code data for the composition sits beside it and never in a shared or hidden default location.

Enabling at spawn, rather than from inside the entry, is the measured difference: Node reads the variable before the entry module is loaded, so the cache covers the host bundle's own static imports as well as the profile graph the composition imports afterwards. Node stores the cache under a version-and-architecture subdirectory, so a runtime upgrade rotates it without a cleanup step.

## Alternatives considered

**`module.enableCompileCache()` at the top of the host entry.** The entry runs after its own import graph is evaluated, so it captures only what the composition loads later. Measured over 12 interleaved rounds per mode against the same development project: 675 ms median spawn→ready with the entry-level call, 675 ms without any cache, 649 ms with the cache enabled before process start.

**Node's default cache directory (no explicit path).** Leaves the directory to `os.tmpdir()`, where another application's runtime or a cleanup daemon can remove it, and it cannot be inspected per installation.

**Pass the directory as an argv element.** The entry parses positional arguments (`runtimeDir`, `projectDir`, and one optional development flag); a second optional positional would make a flag/directory pair order-dependent, while the environment variable is exactly the channel Node documents for this choice.

## Consequences

A repeated launch reuses compiled bytecode for the entire plugin graph instead of reparsing it. The cache is an optimization: an unwritable directory, or `NODE_DISABLE_COMPILE_CACHE=1` in the environment, leaves the launch working without it. The measured gain on the development project is about 4% of spawn→ready (649 ms against 675 ms); the packaged application's runtime sits on slower storage, so the saving is expected to be at least that. This note owns the cache placement and channel only; the [host child decision](2026-09-17-desktop-host-child-process.md) owns the rest of the spawn environment.
