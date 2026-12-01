# Agent Note: The desktop host child runs with a shell-owned compile cache

Status: implemented

## Problem

The Electron shell spawns the desktop host as a Node child under `ELECTRON_RUN_AS_NODE`, and that child starts with no V8 compile cache: every launch reparses and recompiles the composition's plugin graph from source. The cache directory is also a placement decision — Node's default location is a temporary directory shared across applications, which is neither owned by this installation nor stable across the runtime upgrades that happen beside it.

## Decision

[DesktopHostProcess](../../../../apps/desktop/src/host-process.ts) takes the shell's cache directory and passes it to the child as `NODE_COMPILE_CACHE`, Node's documented environment variable, replacing any value inherited from the launching environment. [main.ts](../../../../apps/desktop/src/main.ts) derives it as `host-compile-cache` inside `app.getPath('userData')` — the shell's own per-user state, so V8 code data for the composition sits beside it and never in a shared or hidden default location.

The variable is set at spawn rather than consumed from inside the entry, because Node reads it before the entry module loads: the cache covers the host bundle's own static imports as well as the profile graph the composition imports afterwards. Node stores the cache under a version-and-architecture subdirectory, so a runtime upgrade rotates it without a cleanup step; nothing prunes the previous subdirectories.

The host entry removes both Node-mode launch variables from its own environment once Node has consumed them ([`scrubNodeLaunchVariables`](../../../../packages/util/native-command/README.md)). Removing `ELECTRON_RUN_AS_NODE` makes every later launch of `process.execPath` the host's own responsibility: that binary is the Electron application, so it only runs a script in Node mode. Host code that re-enters the runtime therefore takes its command and environment from [`nodeScriptInvocation`](../../../../packages/util/native-command/README.md) — the Win32 dialog worker, the Windows ACL sandbox runner and its probe, and the local subprocess provider, which applies the rule to anything it spawns whose executable is this process's own binary. The same scrub runs in the [Windows ACL sandbox runner](../../../../packages/sandbox/sandbox-windows-acl/src/runner.ts) before it spawns the confined command: that child inherits the runner's environment block, so it would otherwise receive the Node mode the runner itself was launched with. `NODE_COMPILE_CACHE` would otherwise be inherited by every Node process the host spawns — a test runner, a language server — and have it write into the shell's cache for the rest of its life; `ELECTRON_RUN_AS_NODE` would make an Electron application or the `code` CLI launched from the agent's bash tool run as a headless Node process. The cache itself stays enabled: Node resolved it at startup.

## Alternatives considered

**`module.enableCompileCache()` at the top of the host entry.** The entry runs after its own import graph is evaluated, so it captures only what the composition loads later; against the same development project it produced no measurable change while the spawn-time variable did.

**Node's default cache directory (no explicit path).** Leaves the directory to `os.tmpdir()`, where another application's runtime or a cleanup daemon can remove it, and it cannot be inspected per installation.

**Pass the directory as an argv element.** The entry parses positional arguments (`runtimeDir`, `projectDir`, and one optional development flag); a second optional positional would make a flag/directory pair order-dependent, while the environment variable is exactly the channel Node documents for this choice.

**Leave the launch variables in the child environment and scrub them where commands are spawned.** The scrub would have to be repeated at every spawn site (bash, terminal, language servers, worker threads), and any new spawn site inherits the leak by default. The host process owns neither variable after startup, so it removes them once.

## Consequences

A repeated launch reuses compiled bytecode for the entire plugin graph. The cache is an optimization: an unwritable directory, or `NODE_DISABLE_COMPILE_CACHE=1` in the environment, leaves the launch working without it. Processes the host spawns see neither launch variable, so an Electron or `code` application started from the agent's bash tool opens its own window instead of exiting as Node, and no test runner or language server writes bytecode into the shell's cache. This note owns the cache placement and channel; the [host child decision](2026-09-17-desktop-host-child-process.md) owns the rest of the spawn environment.
