# shres-native-command

Zero-dependency **host subprocess plumbing** in two halves.

`runNativeCommand(command, args, signal)` is a no-shell `execFile` runner for host-native OS integrations: it spawns the executable directly (never a shell string), captures utf8 stdout/stderr, propagates the caller's abort into child termination, and hides the transient console window on Windows. Failures reject with the exit `code` and both captured streams attached, so callers classify (missing tool, cancelled, real failure) without re-running anything. Its consumers are the host-side native integrations: the [`directory-picker-native`](../../host/directory-picker-native/README.md) backend's OS chooser commands and the gateway's open-with-default-application hand-off ([`shres-host-apiproxy`](../../host/apiproxy/README.md) `host.openPath`). The `NativeCommandRunner` type is their injectable command boundary.

`nodeScriptInvocation({ command?, environment? })` answers how to launch a Node script with this process's own runtime. A packaged shres runs under Electron, where `process.execPath` is the application binary: spawning it without `ELECTRON_RUN_AS_NODE` opens a second application window instead of running the script. The desktop host removes that variable from its own environment so children cannot inherit it, so **host code that launches `process.execPath` must take the command and environment from this helper** rather than `process.execPath` and `process.env`. Its consumers are the [Win32 dialog worker](../../host/directory-picker-native/src/win32-dialog-host.ts), the [Windows ACL sandbox runner](../../sandbox/sandbox-local/src/index.ts) with its probe, and the [local subprocess provider](../../subprocess/subprocess-local/src/spawn.ts), which applies the rule to every child it spawns whose executable is this process's own binary. A child whose executable is anything else is left exactly as the caller built it.

It is a **library, not a service or plugin**: no `ctx`, registers nothing, holds no state, emits no events.

## Surface

```ts
import { nodeScriptInvocation, runNativeCommand, type NativeCommandRunner } from '@shres-code/shres-code-native-command'
```

## Model Experience

None, as this is host-side subprocess plumbing; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **No output bounding** — both streams buffer unbounded in memory; every current caller invokes small native tools whose output is a path or an error line. Adopt `shres-output-retention` bounding before pointing this at commands with meaningful output volume.
- **Node mode is decided by executable identity.** `nodeScriptInvocation` recognizes this process's own runtime by the exact `process.execPath` path; a symlink to the same binary supplied by a caller is treated as a different executable and does not receive `ELECTRON_RUN_AS_NODE`.
