# Agent Note: Remote-turn policy for paired devices

Status: proposed

## Problem

The [remote access relay](2026-12-01-remote-access-relay.md) lets a paired phone drive Shres Code on the user's desktop. Encryption keeps the relay out of the content; it does nothing about what the phone can do once its frames reach the Host. A paired device is a new principal on the desktop, and whatever a turn started from it can read, run, or write is reachable to a thief holding an unlocked phone and, on the web client track, to whoever serves the phone's bootstrap code.

The existing controls were built for a single local user. The `/api` surface has the desktop user's reach, and only 47 privileged methods are pinned to loopback. The sandbox confines writes, not reads: under `workspace-write` the Seatbelt profile in [`profiles.ts`](../../../../packages/sandbox/sandbox-local/src/profiles.ts) is allow-default with `(deny file-write*)` and a single read deny for the credentials document, the Landlock grant is `readOnly: ['/']`, bwrap binds `/` read-only, and the Windows ACL backend restricts writes only ([Windows ACL sandbox](../../implemented/feature/2026-08-08-windows-acl-restricted-token-sandbox.md)). An allow-default Seatbelt profile also leaves Mach lookups, Apple Events, and LaunchServices open, so a confined process can ask another process to run code outside the sandbox. Landlock does not mediate connecting to a pathname Unix socket, so the session bus, an SSH agent, or a Docker socket stays reachable. Session history holds the output of every earlier desktop turn, including whatever those unconfined turns read. In-process tools such as web fetch reach the LAN regardless of `network: deny`. And files a turn writes, such as skills, hook configuration, and git internals, run later under the desktop's own policy.

A remote feature built on these controls would hand a phone the user's read access to the whole machine, a path out of the sandbox, every secret earlier desktop turns displayed, and delayed execution on the desktop.

## Proposal

Define one policy for everything that originates from a paired device, owned by a new `host/remote-authority` plugin and enforced where each decision is already made:

- **Admission**: one dispatch path for relay traffic, a default-deny surface-key table, and a verb set the user grants per device.
- **Session visibility**: sessions are private to the desktop; a device sees only sessions created from a remote device or explicitly shared from the desktop, within its workspace scope.
- **Provenance**: a turn is remote when any input claimed into it came from a device, and the sandbox and approval resolvers decide the remote policy themselves.
- **Read confinement**: remote turns read only the workspace, a private temp directory, a private home, and configured toolchain paths.
- **IPC confinement**: remote turns run only on backends that also block Mach, Apple Events, LaunchServices, and host Unix sockets.
- **Tool allow-list**: default-deny at `tools/pre-execute`, with a monotonic guard behind it.
- **Protected paths**: remote turns cannot write the files the harness or git executes later, including through renames and hard links.
- **Approvals and audit**: desktop-only approvals by default, no self-approval, and an audit log of remote mutations.

New packages:

| Package | Role |
|---|---|
| `host/remote-authority` | `ctx.remoteAuthority`: admission table, verbs, workspace scope, session visibility, turn provenance, the remote policy, tool allow-list, protected paths, audit log |
| `api/privileged-surface` | The single declaration of the pinned privileged method set, imported by the client fence and by remote admission |

Existing packages extend the seams that already own each decision ([capability seams](../../implemented/architecture/2026-06-13-capability-seams.md)):

- `sandbox/sandbox`: the per-call `SandboxPolicy` gains `readScope`, `protectedPaths`, `privateTemp`, and `environment`, and each backend's reported enforcement gains `confines: { reads, ipc }`.
- `sandbox/sandbox-policy`: a registered provenance source, so `resolve()` returns the remote policy for a remote turn.
- `sandbox/sandbox-local`: a deny-default remote Seatbelt profile; a remote bwrap profile with its own namespaces; Landlock reports unconfined IPC.
- `sandbox/sandbox-windows-acl`: reports unconfined reads and IPC.
- `fs/fs-sandbox`, `fs/tool-fs`, `fs/tool-str-replace-editor`: the read fence, the protected-path write fence, and the hard-link refusal.
- `fs/tool-fs-search`: remote searches spawn ripgrep through `ctx.sandbox.confine` instead of the unconfined `ctx.subprocess` spawn.
- `core/tools`: presentation resolution gains a turn-presentation source beside the scope chain.
- `subagent/subagent`: `captureDelegatedPolicyOverrides` carries remote provenance into a child.
- `hooks/hooks-claude-code`, `hooks/hooks-codex`: skip executions with remote provenance.
- `client/connection`: imports its privileged set from `api/privileged-surface`.

**Configuration.** The policy is validated plugin Config of `host/remote-authority`, changeable from `cordis.yml` and displayed read-only on the desktop's remote-access Settings page: `readConfinement` (`required` or `unconfined-explicit`), `remoteReadRoots`, `remoteProtectedPaths`, `remoteTurnSandbox`, `remoteTurnAllowedTools`, `remoteEnvPassthrough`, and `remoteEnv`. The approval-answer setting is user-facing and lives in the loopback-pinned `remote-access` Settings namespace the relay note defines. Invalid policy Config fails at load.

## Admission

Remote traffic reaches the Host through exactly one carrier. The shipped fences live in the HTTP route layer: `toFetchHandler(apiProxy)` and the Typert gateway's `invoke` perform no admission, and `apps/desktop-host` builds its shared handler with an empty trust list, by design for single-user pipes ([API browser trust boundary](../../implemented/architecture/2026-07-28-api-browser-trust-boundary.md)). So the relay connector never calls the API Proxy or the gateway directly: it builds its carrier through `ctx.remoteAuthority.admit()`, which runs before the ApiProxy fallback and before the Typert claim. A removal test asserts that deleting the call makes every surface key unreachable.

Admission is keyed on a surface key `{ kind: 'rpc' | 'remote' | 'route' | 'downlink' | 'asset', id }`; every key starts denied, and an unknown key is refused rather than defaulted. A table keyed on `RpcMethodMap` alone would miss most of what the gateway exposes: Typert Remote endpoints across roughly fifteen packages, including a dynamic-plugin `invoke` that runs plugin code, the shield update path, the speech pair, and the plugin-admin, browser-skill, remote-admin, goal, and model-routing planes, plus the routes `POST /api/respond`, `GET|HEAD /api/session.export`, `GET /api/events.mux`, and `GET /api/events.host`. An enumeration test reads the live Typert registry, the method map, and the route table, and fails when any registered entry lacks a rule.

The non-grantable set is the shipped `PRIVILEGED_METHODS` pin set in `packages/client/connection` (47 entries: every `settings.*` and `credentials.*` method, `host.readFile`, `host.pickDirectory`, `host.openPath`, the preset document operations, model discovery, and the remote-control, remote-admin, plugin-admin, and browser-skill planes), plus the Remote endpoints that never appear there (the dynamic-plugin `invoke`, the shield update, the plugin inventory), the export route, and the session-sharing method below. That set moves to `api/privileged-surface`, which both the client fence and remote admission import, and a test asserts both read the same declaration. `host.listDirectory` and `host.createDirectory` are not pinned for loopback clients and stay non-grantable remotely.

The respond route carries two answer kinds, and the client's choice of kind is not evidence. The Host looks up its own pending registry entry for the echoed `rpcId` and asks that entry which verb the answer needs; a payload that does not match the pending entry is refused as `bad-response` before any handler runs.

## The remote verb set

A verb is the unit a user grants, revokes, and reads in the device list. Every method absent from this table, including agent-team methods and command execution, is denied. Every verb applies only to sessions visible to the device.

| Verb | Grants | At pairing |
|---|---|---|
| `session.read` | `session.list`, `session.search`, `session.history`, `session.models`, `session.attachment`, `session.entry`, `subagent.list`, `subagent.history`, `skill.list`, `agentPreset.list`, `workspace.list`, goal reads, both downlinks | granted |
| `session.prompt` | `session.prompt`, `subagent.prompt`, `session.updateQueue`, `session.fork`, `session.selectModel`, `session.rename` | granted |
| `session.create` | `session.create` restricted: an existing in-scope `workspaceId` only, no `cwd`, no `agentPreset` | granted, restricted |
| `turn.cancel` | `session.cancel`, `subagent.interrupt` | granted |
| `question.answer` | `POST /api/respond` answering a pending question | granted |
| `approval.answer` | `POST /api/respond` answering a pending approval | not granted; opt-in only |
| `workspace.manage` | `workspace.create`, `rename`, `delete`, `insertBefore`, `insertSessionBefore`, `archiveSession` | not granted |

`session.entry` is the bounded read of one elided history entry that the relay note's body rules define.

## Workspace scope and session visibility

**Workspace scope.** A device record carries `workspaceScope`: either `all` or an explicit list of workspace ids, chosen at pairing and editable from the desktop.

**Sessions are private to the desktop.** A session is visible to a device only when its workspace is in the device's scope and the session is either remote-origin or shared:

- **Remote-origin**: created by a remote `session.create` or a remote `session.fork`. The creation records `clientSurface: 'remote'` and the device id, and the session stays remote-origin for life.
- **Shared**: the desktop user shared it. `remoteAccess.shareSession { sessionId, shared }` is a desktop-only method in the privileged set; it appends a log-only `remote/share { shared }` session event, declared `ignorable: true`, and an audit line. Sharing is revocable with `shared: false`; unsharing cancels any remote-provenance turn running in that session and removes the session from every device's view at once.

The share prompt states the consequence: "Paired devices will be able to read this session's entire history, including output from tools that ran on this desktop, and to start turns in it." A visible session shows a "visible to paired devices" indicator in the desktop composer, because later desktop turns in it are visible too.

Visibility applies to every read and action. Admission resolves each target to its session before checking visibility and scope: a session id, a subagent id through its parent session, a pending `rpcId` through its owning session, and an attachment id through the Host's own attachment-to-session binding rather than the `sessionId` the client sends. An invisible target answers exactly as a nonexistent one, so the client learns nothing and needs no new error. `session.list`, `session.search`, and `workspace.list` return only visible sessions and the workspaces that contain them; `session.history`, `session.entry`, and `session.attachment` refuse invisible sessions; both downlinks drop frames for invisible sessions. A remote `session.create` produces a remote-origin session in an in-scope workspace. A remote fork is allowed only from a visible session and produces a remote-origin session; a desktop fork of a visible session produces a private session.

**Residual.** A shared session's earlier local tool output, including whatever an unconfined desktop turn read, is readable by the device and enters the model context of remote turns in that session. Read confinement bounds what remote turns read, not what earlier desktop turns already displayed.

**Workspaces too broad to expose.** Remote admission refuses, with `remote-workspace-too-broad`, any session whose canonical workspace root is the filesystem root, equals or contains the user's home directory or `$SHRES_HOME`, or equals or contains a configured read root. Read confinement treats the workspace as a read root, so such a workspace would make the confinement empty.

## Provenance

**Provenance decided inside policy resolution.** `sandbox-policy` gains a registered provenance source: `ctx.remoteAuthority.turnProvenance(agent)` registers itself as the resolver's source for the active turn, so `ctx.sandboxPolicy.resolve({ session?, mode? })` keeps its signature and every caller — the bash and pwsh tools and sandboxed executors, the terminal backend, the filesystem tools, the editor tool, the search tools, and the filesystem sandbox — stays unchanged. For a remote-origin turn the resolver returns `remoteTurnSandbox` (Config, default `workspace-write` with network `deny`) together with the remote read scope, protected paths, private temp directory, and environment. That result outranks the session's last `sandbox/mode` event and the deployment default, and it is a ceiling: an explicit approved mode never widens it, `danger-full-access` never resolves for a remote turn, and the tools suppress their escalation hint in remote turns. A session-level mode event would instead change the desktop's own later turns.

The approval-policy resolution behind `approval/request` consults the same source, so a remote-origin turn's effective policy is `ask` and its answerer set excludes the device whose input started the turn.

**Logged.** A log-only `remote/turn-policy` session event, declared `ignorable: true`, records `{ turnId, provenance, sandboxMode, network, readScope, protectedPaths, approvalPolicy, toolAllowList, presentation }`, and the `sandbox:policy` request-time section reports the resolved mode and states that reads outside the configured roots are refused. The event is appended at turn start and at the step where provenance flips, so the log reconstructs what the model saw at each request ([reconstructable requests](../../implemented/architecture/2026-07-05-reconstructable-requests.md)).

**Propagation.** Provenance travels with the input, not with the connection, and a turn is remote when any input claimed into it carries remote provenance. Steering and queued items carry it on their inbox records; `session.updateQueue` edits preserve the original item's provenance; forks inherit the provenance of the fork request. Anything a remote turn creates that later starts a turn is stamped remote and stays remote: goal continuation rounds, Agent Teams teammate turns triggered by a remote turn's messages, and scheduled or deferred work created during a remote turn.

**Mid-turn flip.** Steering input is claimed at a step boundary, so provenance flips only between steps. From the step that claims a remote input onward, the turn resolves the remote sandbox policy, the remote tool list, and remote presentation; the tool list the model sees therefore changes between two steps of one turn, and `remote/turn-policy` records it at that step. A tool call already executing when the flip is claimed completes under the policy it started with; no call issued after the flip runs under the local policy. A turn never flips back from remote to local.

**Subagent children inherit remote provenance.** `captureDelegatedPolicyOverrides` already captures the parent's sandbox override and pins the child's approval policy to `never` before the child's first await. It also captures the parent turn's provenance; the child's session record stores it, every child turn resolves the remote policy and allow-list, and a resumed child keeps the stamp. Under the default allow-list the delegation tools are denied, so inheritance applies to deployments that add them.

## Read confinement

A remote turn reads only inside its read roots: the session's canonical workspace root, the turn's private temp directory, the device's private home, and `remoteReadRoots`. The shared temp roots (`/tmp` and `os.tmpdir()`) are not remote read roots: on macOS `os.tmpdir()` is the per-user temp directory every application shares, and on Linux `/tmp` holds agent sockets and other users' files.

`remoteReadRoots` is validated Config: every entry absolute, canonicalized at load, and existing; no entry may be the filesystem root, and no entry may equal or contain the user's home directory or `$SHRES_HOME`. Entries beneath the home directory, such as a language toolchain or a module store, are allowed. The default is a per-platform set documented in the `sandbox-local` README — on macOS `/System`, `/usr`, `/bin`, `/sbin`, `/private/etc`, `/dev`, the Xcode and Command Line Tools locations, and `/opt/homebrew`; on Linux `/usr`, `/bin`, `/lib`, `/lib64`, `/etc`, `/opt`, and `/dev` — and a deployment extends it.

The per-call `SandboxPolicy` carries `readScope: { kind: 'unrestricted' } | { kind: 'roots', roots: string[] }`. Local turns resolve `unrestricted`, which is what every backend enforces today. Remote turns resolve `roots` when `readConfinement` is `required`, the default.

- **Seatbelt (macOS).** The remote profile is deny-default (see IPC and process confinement): it allows `file-read-metadata` everywhere so path resolution through ancestor directories works, `file-read*` under each root, and nothing else for reads. A confined process can stat a path outside the roots but cannot list a directory or read a file there.
- **bwrap (Linux).** Each read root becomes its own `--ro-bind` instead of binding `/`.
- **Landlock (Linux).** `readOnly` becomes the read roots; Landlock is not a remote backend while it reports unconfined IPC.
- **In-process filesystem.** `fs-sandbox` gains a read fence beside its write and credential fences: content reads, streams, and directory listings resolve through the existing canonicalizing `checkedTarget()` and refuse a target outside the roots with `FS_SANDBOX_DENIED`, so a symlink alias cannot walk out of a root. `read`, `read_image`, and the editor tool's view inherit it through `ctx.fs`.
- **Search.** `glob` and `grep` spawn the packaged ripgrep binary through `ctx.subprocess`, unconfined. In a remote turn the search root must lie inside a read root, and the binary spawns through `ctx.sandbox.confine` with the remote policy, so a symlink that leads out of a root is refused by the kernel profile rather than by argv.
- **Windows ACL.** A write-restricted token cannot restrict reads.

Each backend reports `confines.reads` as `confined` or `unconfined` for the remote profile. When `readConfinement` is `required` and the selected backend reports unconfined reads, enabling remote access fails with `remote-read-confinement-unavailable`, shown on the Settings page.

**The explicit unconfined choice.** A self-hoster may write `readConfinement: 'unconfined-explicit'`. Remote turns then resolve `readScope: unrestricted`, while IPC confinement, the tool allow-list, protected paths, session visibility, and approval rules still apply. The host registers with the relay as unconfined, and a relay keeps refusing such hosts until its own Config allows them, so running unconfined takes an explicit choice on both sides. The pairing screen states the consequence. A hosted instance that serves other people keeps refusing unconfined hosts.

Read confinement narrows reads to the workspace, the private directories, and the toolchain. It does not stop a turn from reading secrets that live inside a read root, including a `.env` in the workspace.

## IPC and process confinement

A file profile is only a boundary when the confined process cannot ask an unconfined process to act for it. Each backend therefore also reports `confines.ipc`, and remote access refuses to enable with `remote-ipc-confinement-unavailable` when the selected backend reports `unconfined`. There is no opt-out for IPC confinement.

**Seatbelt: a deny-default remote profile.** The local profile stays allow-default; remote turns get a separate profile that starts with `(deny default)` and allows only:

- `process-exec` and `process-fork`, which reach only binaries under the read roots, and `signal` to processes in the same sandbox;
- `file-read-metadata`, reads under the read roots, and writes under the write roots minus protected paths;
- `sysctl-read`, `file-ioctl` and pseudo-terminal use on `/dev` entries, and the POSIX shared memory the notification center publishes;
- `mach-lookup` for a short allow-list of global names a command-line process needs, starting with `com.apple.system.opendirectoryd.libinfo` (user and group lookup), `com.apple.system.notification_center`, and `com.apple.system.logger`; each further name is added only with the tool that needs it, recorded in the `sandbox-local` README.

Everything else is refused, and the profile also states the refusals that matter explicitly so a later allow cannot reopen them: `mach-lookup` outside the allow-list (LaunchServices, the security server, the pasteboard, the window server), `appleevent-send`, `lsopen`, `mach-register`, `file-link`, and `network-outbound`, which covers connecting to Unix sockets. `open -a`, `osascript` driving another application, and the `security` command-line tool all fail inside a remote turn.

**bwrap: the supported Linux remote backend.** The remote bwrap profile unshares the user, PID, IPC, network, UTS, and cgroup namespaces, binds only the read roots and write grants, mounts a fresh `/proc` for its own PID namespace and a tmpfs on `/tmp`, and passes `--new-session` and `--die-with-parent`. The session bus, an SSH agent socket, and `/var/run/docker.sock` are unreachable because their paths are not bound (the default roots exclude `/run`, `/var/run`, and the host `/tmp`); abstract sockets are isolated by the network namespace; `/proc` shows only the sandbox's own processes, so another process's environment is not readable; and `--new-session` stops terminal input injection into the desktop's terminal. A host where bwrap cannot create these namespaces fails its remote probe.

**Landlock: unconfined IPC.** Landlock does not mediate `connect` on a pathname Unix socket, and it scopes abstract sockets and signals only from ABI 6. A Landlock-only host reports `ipc: 'unconfined'`, so remote access refuses to enable there. A seccomp filter that refuses `AF_UNIX` sockets for remote turns would let Landlock report `confined`; it is not part of this proposal.

**Windows ACL.** A write-restricted token confines neither reads nor IPC, so remote access is unavailable on Windows desktops.

The local sandbox provider already prefers a working bwrap over Landlock on Linux; remote enablement consults the selected backend's `confines` report rather than the platform name.

## The remote turn's environment

**Private temp directory.** Each remote turn gets a private temp directory under `$SHRES_HOME/remote-access/tmp/`, created with mode `0700` and removed when the turn ends. `TMPDIR` points there and it is a read and write root. bwrap mounts its own tmpfs on `/tmp` and sets `TMPDIR=/tmp` instead.

**Private home.** Each device gets a persistent private home under `$SHRES_HOME/remote-access/home/`, removed on unpairing or revocation. Remote turns run with `HOME` and `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `XDG_DATA_HOME` inside it, so build caches persist across turns while the user's real home stays unreadable. These directories sit inside `$SHRES_HOME`, which the read-root rule allows (no root may contain `$SHRES_HOME`), and the credentials fence still refuses the credentials document.

**Environment allow-list.** A remote turn's process environment is built, not inherited: `PATH`, `LANG` and `LC_*`, `TERM`, the names in `remoteEnvPassthrough`, the private-directory variables above, and `remoteEnv` entries. Everything else is dropped, including `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `DOCKER_HOST`, and tokens in the desktop's environment.

**Git.** Remote turns set `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL` to an empty file in the private home, and `GIT_TERMINAL_PROMPT=0`, so git neither fails on an unreadable global configuration nor reads the user's credential helpers. `.git` is a protected path, so git is limited to read-only commands; `git status` skips its opportunistic index refresh silently when `.git` is not writable. On Linux those commands work in remote turns. On macOS git is not yet available to remote turns: `/usr/bin/git` is the Xcode command-line shim, which fails under the deny-default profile until its needs — the developer-directory link under `/private/var/db`, the license check under `/Library/Preferences`, and a temp directory — are allow-listed and proven.

**Toolchains.** Toolchain binaries and module stores under the real home are read roots and stay read-only. Build caches land in the private home through `HOME` and the XDG variables. Installing dependencies needs network access, which remote turns deny, so it is not a remote capability; a remote build uses dependencies already present in the workspace. A toolchain whose cache location the defaults do not cover is redirected with a `remoteEnv` entry documented in the `sandbox-local` README.

- **Node from a version manager.** `PATH` passes through, but an entry is usable only when it lies under a read root. The README lists the install roots to add to `remoteReadRoots` — nvm's `~/.nvm` (`NVM_DIR`), Volta's `~/.volta` (`VOLTA_HOME`), and fnm's data directory together with its per-shell `fnm_multishells` directory — and the matching variable goes in `remoteEnvPassthrough`. The Settings page warns when a `PATH` entry lies outside every read root.
- **Rust.** A private `HOME` would move `RUSTUP_HOME` and `CARGO_HOME` into it, and with network denied a private `CARGO_HOME` has no registry. Remote turns therefore set `RUSTUP_HOME` to the real `~/.rustup` (a read root, read-only) and `CARGO_HOME` to a directory in the private home, with `~/.cargo/bin` a read root on `PATH`, and run cargo with `--offline`. A crate without dependencies builds; a crate with dependencies builds only when the workspace vendors them (`cargo vendor` with source replacement in the workspace's `.cargo/config.toml`). Building against the real registry cache is not supported, because cargo writes its package-cache lock there.

**Loopback.** On macOS the profile's `network-outbound` deny also refuses connections to `127.0.0.1`, because Seatbelt cannot tell a server the sandbox started from the desktop's other loopback services; a test suite that starts a local server and connects to it fails in a remote turn on macOS. Inside bwrap's network namespace the loopback interface belongs to the sandbox alone, so the same suite passes on Linux.

## The tool allow-list

The default composition reaches tools with network and delegation reach that a deny-list would have to enumerate and keep enumerating: the web fetch provider, whose README defers SSRF and private-network protection, the search providers, the subagent family, workflow, ralph, jobs, goal, wiki, and every third-party plugin tool. `network: deny` confines processes only, so an in-process fetch from a remote turn would still reach the LAN and loopback services from the desktop. Remote turns therefore resolve their tools from an allow-list, default-deny.

**Enforcement.** `host/remote-authority` registers a `tools/pre-execute` listener ordered first, which refuses a non-listed tool in a remote turn without calling `next()`, and a monotonic `ctx.tools.guard()` behind it, so no later waterfall listener can turn the refusal into permission. Both see calls dispatched from inside `run_code`, which run the full pipeline. Schemas are filtered as well, so the model sees only callable tools.

| Tool | Why it is on the list |
|---|---|
| `read`, `read_image` | Reading the workspace; read-confined |
| `write`, `edit`, `str_replace_editor` | Editing the workspace under the resolved mode and the protected paths |
| `glob`, `grep` | Finding files and text inside the read roots |
| `bash`, `pwsh` | Building and testing, confined by the resolved policy |
| `todo_write` | Turn-local planning with no reach |
| `ask_user_question` | Asking the person holding the phone |

Everything else is denied, including `web_fetch`, `web_search`, `deep_research`, the subagent family, workflow, ralph, jobs, goal, wiki, the skill loader, the terminal tools, the code-runtime and workflow worker tools, the Cordis host runner, self-modification and plugin mounting, and every MCP tool.

- **Terminal tools are denied.** A persistent PTY spawned during a desktop turn keeps its spawn-time policy for its whole life, so reusing it from a remote turn would step around the remote policy.
- **`run_code` is denied.** Code Mode's worker gives containment and not a security boundary: model code reaches Node APIs with authority comparable to bash, and the sandbox policy never applies to the program itself ([Code Mode](../../implemented/feature/2026-06-15-code-mode.md)). The reserved transport cannot be unregistered, but its calls pass `tools/pre-execute`, so the gate refuses them. A deployment that composes a container-class code runtime may add `run_code`; its programs then run under that runtime's confinement, and their sub-dispatches still pass the allow-list.
- **Presentation.** `ToolRuntime.modeFor(scope)` resolves presentation from the scope chain, and under `tools.mode: code` only `run_code` is directly callable, which would leave a remote turn with no callable tool. `core/tools` gains a registered turn-presentation source consulted before the scope chain; `host/remote-authority` registers it, so a remote turn presents its allowed tools as native function calls whatever the composed mode. `remote/turn-policy` records the presentation, and the changed tool list costs the prompt cache.
- **Extension.** `remoteTurnAllowedTools` adds names; every name must exist in the composed registry at load or the plugin fails loudly. A tool that starts agents is addable only when its provider captures remote provenance; only the subagent family does, so Config validation rejects workflow, ralph, and jobs. A device's grants may narrow the list and never widen it.

**Hook bridges skip remote turns.** `hooks-claude-code` and `hooks-codex` listen on `tools/pre-execute` and `tools/post-execute` and run user-configured commands, with the tool input, outside any sandbox. For an execution with remote provenance both bridges call `next()` without running a hook, so remote-supplied input never reaches an unconfined command. A user's hook-based guards therefore do not apply to remote turns; the remote policy applies instead.

## Protected paths

A remote turn that can write the workspace can arrange execution that later runs outside its own policy: a skill under `.agents/skills` or `.shres/skills` loads into later desktop turns, a hook configuration file runs when a deployment points `configPath` inside the workspace, and `.git` internals (hooks, `core.hooksPath`, `core.fsmonitor`, filters) decide what the user's next `git` command runs. Remote turns therefore cannot write `remoteProtectedPaths`: workspace-relative validated Config defaulting to `.git`, `.shres`, `.agents/skills`, `.claude`, and `.codex`, plus every composed hook bridge `configPath` that resolves inside the workspace, added at load. Config validation rejects absolute entries and `..` segments. `$SHRES_HOME` needs no entry: it lies outside the workspace and outside the remote write roots, apart from the private directories.

A protected path is protected as an entry and through its ancestors. Renaming an ancestor and putting a staged directory in its place would otherwise replace a protected subtree without writing under it, and a hard link would let a write to an unprotected name change a protected file's contents. Every backend closes both:

- **Seatbelt.** For each protected path the remote profile denies `file-write*` on its subpath and on the literal path of every ancestor strictly below the workspace root, so neither the protected entry nor any ancestor entry can be created, renamed, or removed. The profile denies `file-link` outright.
- **bwrap.** The workspace root is bound read-only and each writable sibling subtree along the way to a protected path is bound read-write on its own; the workspace root and every ancestor of a protected path stay in the read-only part. Existing files directly inside those ancestor directories, such as the workspace root, are bound read-write individually. Renames and hard links across bind mounts fail with `EXDEV`, and nothing in the read-only part can be renamed or linked into.
- **Landlock.** Where Landlock is used for local turns, the same complement grants apply, and `LANDLOCK_ACCESS_FS_REFER` is granted only on the writable subtrees, so a rename or link out of a protected tree or an ancestor is refused; ABI 1 refuses every cross-directory rename and link.
- **In-process tools.** A remote turn's write refuses a target under a protected path, a rename or removal of a protected path or any of its ancestors, and a write to a regular file whose link count is greater than one, because a hard link cannot be shown to stay outside the protected set.

A confined process on Linux cannot create any new entry directly in the workspace root or in another ancestor directory. The in-process tools can. A Seatbelt process can create other entries in an ancestor directory, but cannot create, rename, or remove the ancestor names themselves.

**Existing hard links stay a residual.** A hard link to a protected file that already exists, with its other name outside the protected set, stays writable by that name through `bash`, because Seatbelt and the bind-mount schemes decide by path; only the in-process tools refuse it through the link count. Remote enablement does not scan for such links. A remote turn cannot create one, so they come from the user or desktop tools; a scan at enablement goes stale the moment a desktop tool creates a link; and git's local clones hard-link object files, so a scan would refuse ordinary workspaces.

Package scripts, build files, test files, and `AGENTS.md`-style instruction files stay writable. Running repository code is what a development turn is for, and an instruction file is text that later turns read under the desktop's policy, the same exposure as any edited source file.

## Approvals and audit

`approvalAnswer` is `desktop-only` by default, with `remote-with-confirmation` as the alternative. Widening it needs a desktop-side confirmation carrying a `GestureLedger` token and registers a phone second factor, a WebAuthn credential or a six-digit code shown on the desktop, which every remote approval then prompts for. Even when enabled, a turn whose own input came from a phone cannot be approved from that phone: the answer must come from another device or the desktop ([approval seam](../../implemented/feature/2026-07-06-approval-seam.md)). Because the default answerer is the desktop, a remote turn that needs approval waits until someone is at the desktop; the client says "waiting for approval on your desktop", and the phone can always cancel.

`host/remote-authority` owns `$SHRES_HOME/remote-access/audit.jsonl`: one JSON line per remote-originated mutation and per desktop share change, `{ at, deviceId?, deviceLabel?, surface, method, sessionId?, outcome }`, no message content, rotated at 4 MiB with one previous file retained. In the session log, `approval/decided` gains an optional additive `answerer: { surface, deviceId? }` field, and a new log-only `question/answered` event records the same provenance, declared `ignorable: true` because an unknown event member that is not ignorable makes older builds refuse the log. Both are audit facts and never model-visible. The Settings page renders the last 50 records with device labels.

Every remote mutation records `clientSurface: 'remote'` with the device id. For prompts the field rides the same `user/rpc` message beside `clientTimeZone`. It stays out of the model transcript because the provider serializer emits role and content only: `deriveEventMessage` returns the `user/message` object as-is, so the field reaches serialization and is dropped there.

**Pairing-screen consequences.** The desktop's pairing confirmation states, from the running configuration: that the device can start turns that run tools on this machine; which workspaces it can see, and that it sees only sessions it creates or that the user shares; that with read confinement remote turns read those workspaces and the configured toolchain paths, or under `unconfined-explicit` anything the user's account can read; that remote turns can edit workspace files outside the protected paths, cannot commit with git, and on macOS cannot run git at all or connect to local servers; that remote builds cannot install dependencies; and that the user should review remote changes before running them from the desktop; and that a turn needing approval waits for the desktop.

## Threat model

These rows cover what a paired device, or code acting as one, can do on the desktop. Transport, relay, pairing, and client-code threats are in the [relay note's threat model](2026-12-01-remote-access-relay.md#threat-model).

| Attacker | Capability | Mitigation and residual |
|---|---|---|
| **Stolen unlocked phone** | Starts turns that read, run, and write on the desktop; reads visible sessions | Session visibility, workspace scope, the remote sandbox mode, read roots, IPC confinement, protected paths, the tool allow-list, desktop-only approvals with no self-approval; revocation from the console. **Residual: with read confinement, the thief reads the scoped workspaces, the toolchain paths, and the full history of remote-origin and shared sessions, including local tool output in a shared session; under `unconfined-explicit`, anything the user's account can read. The thief can modify workspace files outside the protected paths and run sandboxed builds** |
| Bootstrap code acting as a device (web track) | Everything a stolen phone can do, on every desktop paired through that origin | The same policy bounds it; it never reaches the privileged plane. The relay note owns why this attacker exists |
| Remote turn escaping through IPC | Asks an unconfined process to run code: LaunchServices, Apple Events, the session bus, an agent or Docker socket | Remote access runs only on backends reporting `ipc: 'confined'`: the deny-default Seatbelt profile and namespaced bwrap. Landlock-only and Windows hosts refuse to enable |
| Remote turn arranging delayed execution | Writes files that a later desktop turn, a hook, or git runs under a wider policy | Protected paths with ancestor and hard-link handling; hook bridges skip remote turns. **Residual: package scripts, build and test files, and instruction files remain writable and run or are read later under the desktop's own policy** |
| Earlier desktop turns' output | Secrets an unconfined local turn displayed | Sessions are private unless remote-origin or shared, and the share prompt states the consequence. **Residual as stated for shared sessions** |
| Remote input reaching hook commands | User hook commands run with remote-supplied tool input outside the sandbox | Hook bridges skip remote-provenance executions |

## Open decisions

**Session visibility is the user's to confirm.** This note makes sessions private to the desktop, visible to a device only when remote-origin or explicitly shared. The alternative is to let a device open every in-scope session and elide local-provenance tool results that fall outside the remote read roots, both from remote reads and from remote turns' model context. Elision is weaker: a tool result cannot be classified reliably by path when a shell command mixes outputs, assistant messages and compaction summaries restate what tools returned, and a remote turn would see a different context from the one the desktop's model saw, which complicates reconstructing requests from the log. Sharing keeps every rule exact at the cost of an explicit desktop action.

## Alternatives considered

**Stating that a paired phone has the user's read access instead of confining reads.** Cheaper and honest, and it makes every paired phone, and on the web track whoever serves the bootstrap, a reader of SSH keys, cloud credentials, and every repository on the machine. It survives only as the explicit `unconfined-explicit` choice, which needs Config on both the desktop and the relay.

**Denying known secret paths instead of positive read roots.** An unbounded enumeration that fails open on the next credential location. Positive roots fail closed at the cost of a maintained toolchain list.

**Allow-default Seatbelt with IPC denies added.** Denying `mach-lookup`, `appleevent-send`, and `lsopen` on top of the allow-default profile is the smallest change, and every operation the denies miss stays open. A deny-default profile fails closed, and each allowance is a recorded decision.

**Seccomp on Landlock instead of requiring bwrap.** A seccomp filter refusing `AF_UNIX` sockets would let Landlock-only hosts run remote turns, and it adds a second confinement mechanism to build and prove. bwrap already confines IPC through namespaces and is the Linux backend the provider prefers.

**Degrading on a backend that cannot confine reads or IPC.** Running with in-process fences only would leave `bash` able to read anything or leave the sandbox, so the guarantee would hold for some tools and not others. A named refusal keeps it uniform.

**Every in-scope session visible, with local results elided.** Recorded under Open decisions.

**A deny-listed toolset.** A tool nobody listed is reachable. The allow-list makes the default safe and every addition a recorded Config change.

**Running hook bridges on remote turns.** Hook-based guards would keep applying, and remote-supplied input would reach user commands running outside any sandbox. Skipping them keeps the remote policy the only authority.

**Session-level mode events instead of turn-scoped provenance.** A session mode event would silently change the desktop's own later turns, because the session mode is durable.

**Refusing only wider-policy terminals instead of denying terminal tools.** The check must be right on every reuse path; denying the tools is provable in one place.

**Protecting whole top-level directories only.** Protecting `.agents` entirely would close the rename route without ancestor rules and block routine edits to notes and documentation under it. Ancestor-entry denies keep the protected set narrow.

## Acceptance criteria

- The surface enumeration test fails when any registered RPC, Remote endpoint, route, or downlink lacks a rule; removing the single `admit()` call makes every surface key unreachable.
- A device sees only remote-origin and shared sessions in its scope: a private session is absent from `session.list` and `session.search`, answers as nonexistent to `session.history`, `session.entry`, and `session.attachment` (including an attachment id paired with a visible `sessionId`), and sends no downlink frames. Unsharing cancels a running remote turn and hides the session at once. A session rooted at the home directory, or one containing a read root, is refused with `remote-workspace-too-broad`.
- A remote turn resolves its sandbox mode, read roots, protected paths, tool allow-list, and presentation, and the log alone reconstructs what the model saw at each request, including a turn whose provenance flipped at a step boundary; a mode-resolution test proves native presentation for a remote turn under `tools.mode: code`.
- With read confinement required, a remote turn cannot read `~/.ssh`, the shared temp directory, or another user-home file through `bash`, `read`, `read_image`, `glob`, or `grep`, while a local turn on the same session can; proven on a real Seatbelt backend and a real bwrap backend.
- Inside a remote turn on macOS, `open -a`, `osascript` addressing another application, and `security find-generic-password` fail; on Linux, connecting to the session bus, an SSH agent socket, and a Docker socket fails, and `/proc` lists only sandbox processes.
- A desktop whose selected backend reports unconfined reads or IPC fails to enable remote access with `remote-read-confinement-unavailable` or `remote-ipc-confinement-unavailable`; a Landlock-only Linux host and a Windows host both refuse.
- On macOS and Linux, a Node build succeeds in a remote turn from a Homebrew or system Node and from a version-manager install root added to `remoteReadRoots`; a dependency-free Rust crate and a crate with vendored dependencies build with `cargo --offline` against the real, read-only `RUSTUP_HOME`; caches land in the private home.
- On Linux, `git status` and `git log` work in a remote turn. On macOS a remote turn's git call fails with a denial, and the pairing screen says git is unavailable; this criterion changes when the shim's needs are allow-listed.
- A test suite that starts a local server passes in a remote turn under bwrap and fails on macOS with a network denial.
- A remote turn cannot invoke `web_fetch`, `web_search`, the subagent tools, `run_code`, the terminal tools, or any MCP tool, proven through `tools/pre-execute` including calls from inside `run_code` and a later listener that tries to allow; a subagent child of a remote turn, where a deployment allows delegation, resolves the remote policy; Config naming a workflow tool fails at load.
- A hook bridge runs no command for a remote-provenance tool execution.
- A remote turn cannot write a protected path through the filesystem tools or `bash`, cannot replace one by renaming an ancestor and moving a staged directory into place, and cannot change one through a hard link; each bypass has a refusal test on Seatbelt and bwrap.
- An approval of a turn from the phone that started it is refused.

## Risks

Read confinement fails asymmetrically. A root list that is too narrow breaks builds in ways that look like harness bugs, so the default ships per platform, a denial names the refused path, and the acceptance criteria include real builds on each platform. A root that is too wide silently re-admits a secret and no check detects it. On macOS a confined process can still stat paths outside the roots, so file existence, size, and timestamps remain observable.

The deny-default Seatbelt profile will meet command-line tools that need a Mach service the allow-list lacks. A probe on a macOS host ran `ls` and `node` under a deny-default profile of about fifteen rules while refusing `~/.ssh` and `security list-keychains`; the Xcode command-line shim behind `/usr/bin/git` failed for want of a temp directory and at its Xcode license check, which is why git is unavailable to macOS remote turns until those needs are allow-listed. Each tool's needs are found and recorded one at a time, and the allow-list grows only with a named reason.

Remote access is unavailable on Windows desktops and on Linux hosts where bwrap cannot create its namespaces, including distributions that restrict unprivileged user namespaces without a bwrap exception. This is a stated product gap.

Sharing is the user's decision and its consequence is broad: a shared session exposes everything earlier desktop turns displayed. The share prompt and the composer indicator carry that, and session visibility remains an open decision for the user to confirm.

The confinement is not a boundary against the workspace's own contents. A remote turn can read a `.env` inside a workspace and write package scripts, build files, and instruction files that later run or are read under the desktop's wider policy.

Protecting `.git` means remote turns cannot commit, check out, or stash. Denying `file-link` and refusing writes to files with more than one link means package managers that hard-link from a store fall back to copying or fail, and files already hard-linked into a workspace cannot be edited remotely. On Linux a confined process cannot create a new entry directly in the workspace root.

The policy touches enforcement sites that already have owners — the sandbox profiles, the filesystem fences, the tool registry, the hook bridges, and delegation — and a mistake there is invisible to tests that exercise only permitted paths. The acceptance criteria are therefore refusal tests through the real executor and real backends.
