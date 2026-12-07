# Agent Note: Remote access relay and paired-device client

Status: proposed

## Problem

Shres Code runs on the user's own machine, and every client reaches it from that machine. The served Web client passes the `/api` browser-trust fence because the same Host serves it ([API browser trust boundary](../../implemented/architecture/2026-07-28-api-browser-trust-boundary.md)); the desktop application owns its transport over framed pipes ([desktop transport seam](../../implemented/architecture/2026-09-17-desktop-transport-seam.md), [desktop host child process](../../implemented/architecture/2026-09-17-desktop-host-child-process.md)); and `shres web --host 0.0.0.0` is an explicit all-interface mode with no authentication layer ([web bind address](../../implemented/feature/2026-07-22-web-bind-address.md)). A user who wants to answer one question, approve one tool call, or stop a runaway turn from a phone has no supported path. The existing remote plane does not cover it either: the SSH tunnel controller in `host/remote-control` connects a local GUI to a remote daemon ([remote connect](../../implemented/architecture/2026-08-29-remote-control-pr1.md)), which requires reaching the machine that hosts the session rather than reaching the person.

Opening a port is the obvious answer and the wrong one. The `/api` surface is a single-user service with the reach of the desktop user: the loopback pin protects 47 privileged methods, and everything else — prompts, approvals, sessions in every workspace — is reachable to whoever can open the socket. Handing that surface to the network needs authentication, authorization, and a transport that does not assume a browser on the same machine.

A hosted relay removes NAT traversal from the user's problems by having the desktop connect outbound, and it puts a third party on the message path. Content confidentiality must therefore be independent of the relay's honesty, and the design must be explicit about the one place where a hosted deployment still asks the user to trust someone: the code the phone runs.

A paired phone is also a new principal on the desktop. What a device may read, run, and write there, and how that is enforced, is owned by the [remote-turn policy](2026-12-01-remote-turn-policy.md); this note owns how a device reaches the desktop at all.

Three facts about the existing tree shape the proposal. The client already has a transport seam that replaces HTTP and WebSockets with a supplied carrier, so a new carrier extends the client rather than forking it. The client already hides privileged affordances from a page that does not own its Host, so a remote page loses them without new UI logic. And the session log is the source of model context and of replay ([ranged history restore](../../implemented/architecture/2026-12-01-ranged-history-restore.md)), so a dropped connection costs a refetch rather than a lost turn.

## Proposal

Add a self-hostable relay, a pairing protocol that establishes end-to-end encryption between a device and a desktop, and two client tracks that run the user's own client build against a remote Host. The desktop opens no inbound port, the relay routes opaque sealed frames, and remote access is off until a user enables it, pairs a device, and grants it access. Everything a device does on the desktop runs under the [remote-turn policy](2026-12-01-remote-turn-policy.md).

```
 Desktop (user's machine) — no inbound port
 apps/desktop-host
   ├─ /api  Typert Remote gateway + ApiProxy fallback
   ├─ host/remote-authority   the only dispatch path for relay traffic
   ├─ host/relay-link         off until the user enables remote access
   └─ asset handlers          boot graph, /plugins bundles, dist, export
         ▲ sealed frames; Noise KK per attach; keys zeroized on close
         │ outbound wss
 ┌────────▼──── relay origin ────────────────────────────────┐
 │ relay/server  account gate · registration · presence      │
 │               frame router · quota · abuse · push fanout  │
 │ relay/store   sqlite (self-host) | postgres (hosted)      │
 │ sees routing ids, sizes, timing; no content               │
 └────────┬──────────────────────────────────────────────────┘
          │ outbound wss with a device token
 ┌────────▼──── phone: two client tracks ────────────────────┐
 │ (web)    bootstrap page + fetch-shim worker, served from  │
 │          a separate static origin                         │
 │ (native) signed shell: crypto, carrier, scheme handler    │
 │ both: the interface and plugin bundles come from the      │
 │       user's own desktop over the seal                    │
 └───────────────────────────────────────────────────────────┘
```

New packages, each a Cordis plugin with validated Config and no deployment-specific defaults:

| Package | Role |
|---|---|
| `relay/protocol` | Branded ids, envelopes, outer and inner frame codecs, version tables |
| `relay/crypto` | Noise KK session, frame sealing, padding, replay window, SAS; the only importer of libsodium |
| `relay/store` | `ctx.relayStore`: `sqlite`, `postgres` |
| `relay/presence` | `ctx.relayPresence`: `local`, and `postgres` for cross-replica routing |
| `relay/push` | `ctx.push`: `webpush`, later `apns` and `fcm` |
| `relay/server` | `ctx.relayServer`: account gate, registration, router, quota, upgrade `Origin` check, read-confinement requirement |
| `relay/account` | `ctx.relayAccount`: device list, kill switch, per-account quotas |
| `apps/relay` | `shres-relay serve` bin and container image; serves the protocol endpoint and health probes only |
| `apps/relay-console` | The authenticated account console: devices, revoke, bandwidth, terms |
| `apps/mobile` | The native shell: crypto, carrier, scheme handler, and pairing screens, signed; it bundles no interface |
| `host/relay-link` | `ctx.relayLink`: `off` (inert default), `remote` connector, pairing ledger, device registry, audit log |
| `client/relay-bootstrap` | The web track's bootstrap page and fetch-shim service worker, built as static files; no application code |
| `client/relay-transport` | The sealed carrier mounted in the client page: `fetch`, downlinks, pairing screens |
| `client/ui-remote-access` | Desktop Settings page: enable, QR, devices, scope and grants, session sharing, revoke, audit view, enforcement facts |

`client/connection` gains the transport hooks the client tracks use. The packages that enforce what a device may do — `host/remote-authority`, `api/privileged-surface`, and the sandbox, filesystem, tool-registry, delegation, and hook-bridge extensions — belong to the [remote-turn policy](2026-12-01-remote-turn-policy.md#proposal).

**Off by default.** A loopback-pinned `remote-access` Settings namespace holds what the user supplies: `enabled: false` by default, the relay URL, the OIDC issuer and client id, and the approval-answer setting. The relay URL has no default, so a fresh install never dials anything, and because the namespace sits in the pinned `settings.*` plane it can never be read or written over the relay. The remote-turn policy is validated plugin Config that its note defines. Enabling with a missing or invalid relay URL or issuer fails loudly at the earliest resolvable point.

## Relay, registration, and presence

The host opens one `wss://<relayHost>/relay/v1` connection and sends `relay.register { v: { min, max }, hostId, accountSubject, hostPubKey, caps: { maxChunkBytes, bodyMaxBytes, queueFrames, queueBytes }, readConfinement, leaseSeconds }`. Authentication belongs to the relay's identity mode: `oidc` presents an authorization-code+PKCE token, `static` presents a configured `registrationSecret` for a deployment with no identity provider. The answer is `relay.registered { hostId, replicaId, leaseSeconds }` or a named refusal (`relay-version-incompatible`, `account-suspended`, `quota-exceeded`, `caps-incompatible`, `origin-rejected`, `read-confinement-required`). The relay binds `hostId` to `accountSubject` on first registration and refuses a second claim.

**Desktop sign-in.** The desktop acquires its OIDC token with authorization code and PKCE as a public client. A packaged desktop build registers a private-use URI scheme with the operating system and uses it as the redirect, so sign-in binds no socket. A build without that registration, such as a source run, uses the loopback redirect: it binds `127.0.0.1` on an ephemeral port for one authorization round trip started by the user, accepts one request carrying the expected `state`, and closes. That transient listener is the only socket the desktop binds for remote access; relay traffic never arrives on an inbound port.

**Upgrade admission.** WebSockets are not CORS-restricted, so a script on one hostname can open a socket to another, and a token alone is not an admission policy. The relay checks the `Origin` header on upgrade against the deployment's configured allow-list — the bootstrap origin for the web track, and either the shell's own scheme or no `Origin` for the native track — in addition to the device token, and refuses with `origin-rejected`. This bounds confused-deputy use; it does not survive a relay-process compromise.

**Read-confinement requirement.** The host's `readConfinement` field reports whether its remote turns run with read roots or under the explicit unconfined choice the [remote-turn policy](2026-12-01-remote-turn-policy.md#read-confinement) defines. `relay/server` Config `requireReadConfinement` defaults to `true`. A host that registers with `readConfinement: 'unconfined'` is refused with `read-confinement-required` unless the relay's Config writes `false` out. The check enforces the operator's policy against a misconfigured desktop; it cannot prove what a modified desktop does, and it does not need to, because the desktop belongs to the user whose data it exposes.

**Presence is a lease, not a flag.** `host.heartbeat` every 20 s renews `host_presence { hostId, replicaId, leaseExpiresAt }` with a 45 s TTL, both validated Config. Twenty seconds sits inside the idle timeout an edge typically applies to a quiet WebSocket. The phone reads the lease before opening a session rather than inferring connectivity from a socket it cannot see, and a desktop whose heartbeat fails shows `relay unreachable` instead of silently dropping remote access.

**One replica at launch.** A hosted deployment starts with a single relay replica and the `local` presence provider. A restart drops every connection, and each phone reconnects and refetches from durable history, so a restart costs a reconnect rather than a lost turn. Cross-replica routing is a later milestone: `relay/presence` gains a `postgres` provider over advisory leases and `LISTEN/NOTIFY`, leases carry the owning replica's address, a replica receiving an attach for a host it does not own dials that address on an internal port authenticated by a shared deployment secret, and the accepting replica verifies that the lease names its own replica id before forwarding, so a restarted process that inherited a dead replica's address cannot accept traffic addressed to the previous owner.

## Pairing

The QR code is the out-of-band channel and the only place the pairing secret exists. Its payload is `{ v, relayUrl, hostId, pairingId, pairingSecret(32B), desktopStaticPub, expiresAt }`, base64url-encoded, with no code hash, because no browser mechanism could enforce one. The desktop's pairing screen first asks which app will pair, and the QR form follows the track:

- **Native track**: a non-URL payload, `SHRES-PAIR:1:<payload>`, read only by the native app's in-app scanner or pasted into it. A system camera shows it as text and opens nothing, so no web origin ever receives the secret.
- **Web track**: `https://<bootstrap-origin>/pair#<payload>`. The payload rides in the fragment, which a browser never sends to a server, and never in the query string, which reaches servers, logs, and referrers. Code on the bootstrap origin does read the fragment; that is the operator trust the web track already carries.

Pairing happens inside the installed application. iOS keeps separate storage for a Safari tab and a home-screen app, so a key generated in a tab belongs to a different device from the one the user opens later. The installed web app scans the web form with its own camera screen or accepts the pasted link. When a system camera opens the link in a browser tab instead, honest bootstrap code reads nothing from the fragment, clears it with `history.replaceState`, and tells the user to open the installed app and scan there.

The sealed claim carries a `track` hint, and the desktop labels the device "web app" or "native app (as reported by the device)". The hint is unauthenticated: web-track code can claim to be native, so the label informs the user and authorizes nothing.

1. The desktop mints `pairingId` and `pairingSecret`, valid 120 s, at most 32 outstanding, reusing `GestureLedger` from `host/remote-control` (128-bit nonces, delete-first consumption, replay refusal; [remote admin namespace](../../implemented/architecture/2026-08-30-remote-admin-namespace.md)). Exactly one claim is accepted per `pairingId`.
2. Two derived keys, never one: `kDev = KDF(pairingSecret, "shres-pair-v1/device→host")` and `kHost = KDF(pairingSecret, "shres-pair-v1/host→device")`, each with its own counter starting at zero.
3. Phone to relay: `pair.request { pairingId, deviceId, deviceStaticPub, sealedClaim }`, where `sealedClaim` under `kDev` binds `{ pairingId, hostId, deviceId, deviceStaticPub, protocolVersion }`. The relay routes it by its own `pairingId → hostId` record and never sees the secret.
4. Host to phone: `pair.accept { hostStaticPub, sealedAck }` under `kHost`, binding the same transcript plus the device's fields echoed back.
5. SAS: `h = BLAKE2b(transcript)` over both static publics, `pairingId`, `hostId`, `deviceId`, and the chosen protocol version; the digits are `KDF(h, "shres-sas-v1") mod 10^8`, zero-padded. The desktop requires an explicit numeric confirmation within 120 s, and an unanswered prompt expires rather than auto-accepting.
6. The user chooses the device's workspace scope on the desktop ([workspace scope](2026-12-01-remote-turn-policy.md#workspace-scope-and-session-visibility)). The host writes `{ deviceId, deviceStaticPub, label, pairedAt, pairEpoch, grants, workspaceScope }` to the OS keychain and calls `relay.device.grant { deviceId, hostId }`; the relay mints a device token bound to `(accountSubject, hostId, deviceId)`.

Before the user confirms the digits, the screen states the consequences the [remote-turn policy](2026-12-01-remote-turn-policy.md#approvals-and-audit) lists for the running configuration.

Re-pairing a device id mints a new static key, increments `pairEpoch`, and replaces the old record atomically; the previous key is refused from that moment even if its record survived a crash. The OIDC principal does not authorize a device to a host: it binds hosts and devices to an account for quota, abuse attribution, suspension, and the device list. The pairing secret and the static keys authorize access.

## End-to-end encryption

**Cipher suite.** `Noise_KK_25519_ChaChaPoly_BLAKE2b`, the specification's names. `relay/crypto` implements it over libsodium primitives and validates against the published Noise test vectors before its own; a build that fails those vectors does not load. Only this package imports libsodium, and the wasm is pinned and hashed. The static DH is delegated to WebCrypto on the web track and to the platform keystore on the native track.

**Handshake, per attach.** Pairing mints statics and no shared secret. Every attach runs a fresh KK handshake: the device is the initiator, both statics are known from pairing (the device learned the host's from the QR, the host learned the device's from the pairing claim), and the prologue is `"shres-relay-v1" || hostId || deviceId || protocolVersion || attachId || attachNonce(16B)`. KK is two messages, and both travel as opaque `kind: 'handshake'` blobs the relay only forwards. Both messages carry empty payloads. Message 1 is protected only by `es` and `ss`, so the host keeps a bounded replay cache of `(deviceStaticPub, ephemeralPub, attachNonce)` with a 10-minute TTL and refuses a repeat.

**Key confirmation.** No application frame is accepted before `Split()`, and a `sealed` frame arriving earlier is refused with `handshake-required`. After message 2 the host has not yet seen proof that the device derived the same transport keys, so the host sends no application frame until the first device transport frame decrypts and verifies. The device's first transport frame is its first request. A handshake that completes and then goes quiet is closed by the attach timeout without the host writing any session data into it.

**One key schedule.** `Split()` yields two Noise CipherStates, one per direction, and those are the transport keys. There is no separate frame-key derivation, no per-stream prefix, and no generation counter in any KDF: direction separation is structural and the CipherState's nonce counter is the only nonce. Multiplexing rides inside the ciphertext as an inner envelope `{ v, kind, streamId, ... }`, so the relay sees neither stream ids nor message kinds.

**Streams.** `streamId` is 128 random bits from the opener's CSPRNG, never reused for the life of the connection, and a duplicate closes the connection. Nonces come from the CipherState and keys are per attach, so a stream id only demultiplexes, which is why reuse is a protocol error rather than a nonce-reuse failure.

**Naming.** `attachId` counts attaches per device and appears in the prologue and the presence lease; `pairEpoch` counts re-pairings of a device and lives in the device record. They are never interchangeable.

**Rekey.** At exactly `2^24` frames sent and `2^24` received each side calls `Rekey()` on the corresponding CipherState; the transport is ordered and lossless, so the counters agree without negotiation and the 64-bit nonce wrap is never approached. Separately, a fresh handshake every 24 hours, carried as a `kind: 'rehandshake'` inner frame and cut over by a `switch` confirmation, replaces both CipherStates and gives post-compromise security. Retired keys are zeroized at cutover; a frame bearing one fails to decrypt and closes the connection, because silently dropping it would desynchronize a body.

**What persists.** Only the statics persist. The desktop's X25519 private key lives in the OS keychain, which protects it with the login credential and the application's ACL and lets the application read it while unlocked: keystore protection, not hardware binding, because X25519 has no Secure Enclave equivalent; a P-256 static with ECDH is the future option. The phone's static is a non-extractable `CryptoKey` in the bootstrap origin's IndexedDB on the web track (`crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])`, with the static DH performed against the handle), and a keystore item on the native track. Per-connection ephemerals and every session key are ordinary bytes in memory, zeroized at close and never persisted: forward secrecy comes from erasure, not from non-extractability. An attacker with the phone's storage gets the static key, which allows impersonation until revocation, not the recorded traffic.

**Padding.** The plaintext is padded inside the seal to one of the configured buckets (256 B, 1 KiB, 4 KiB, 16 KiB, 64 KiB, 256 KiB) before encryption, so ciphertext length reveals only the bucket.

**Test vectors.** `relay/crypto/tests/vectors/` holds the upstream Noise vectors it must reproduce, plus protocol-document vectors for a full KK transcript, frame seal and open in both directions, a replayed message 1, an application frame before completion, the host's silence until a device frame verifies, a duplicate stream id, padding across every bucket, a rekey boundary, a rehandshake cutover, SAS derivation, and chunk reassembly including a truncated body.

## Streams, bodies, and resume

One WebSocket per peer carries every stream. The outer frame is `u32be length | u8 type | payload` with types `register`, `registered`, `attach`, `handshake`, `sealed`, `ping`, `pong`, `close`, `error`; only `sealed` and `handshake` carry ciphertext, and the routing header is `{ src, dst }` alone, because stream identity is inside the seal.

Inside the seal three stream kinds carry the `/api` surface: `unary` (one `ClientRequest`, one `ServerResponse`, correlated by the existing `rpcId`), `respond` (`ClientResponse`), and `down` (`events.mux` or `events.host`). A fourth kind, `asset`, carries the boot and bundle requests of the client tracks. Each carries a body, and a body is chunked: `body.start { bodyId, totalBytes? }`, `body.chunk { bodyId, index, slice }`, `body.end { bodyId }`. Every chunk is its own sealed frame, so the 256 KiB figure is a chunk cap rather than a message cap.

Limits are validated Config enforced by the receiver: `maxBodyBytes` 8 MiB, `maxChunks` 512, `bodyTimeoutMs` 30 000, `maxOpenBodies` 8 per connection, `maxStreams` 32 per connection, `reassemblyBudgetBytes` 16 MiB per connection, a four-chunk credit window per stream, and the per-stream queue of 4 096 frames and 2 MiB that matches the Host gateway's event-queue bounds ([desktop long-chat performance](../../implemented/architecture/2026-11-08-desktop-long-chat-performance.md)). The connection-level budget exists because per-body limits alone let one peer hold many half-finished bodies at once; only an authenticated peer can force reassembly, since a frame is verified before anything is buffered.

**Oversized history on a phone.** A single tail page can exceed `maxBodyBytes`, because the range budget is 2 MiB plus an always-served first page and base64 images sit inside tool results. For consumers whose device carries `clientSurface: 'remote'`, the host elides any entry larger than `remoteEntryMaxBytes` (64 KiB) to `{ elided: true, reason: 'size', ref }` and the client fetches the bytes on demand by kind. Images keep their existing path: `ref.kind = 'attachment'` with an `attachmentId`, fetched through `session.attachment`, bounded by the image limits plus base64 overhead, which a startup check asserts `bodyMaxBytes` exceeds. Large text results, the common oversized entry and one with no attachment id, use `ref.kind = 'entry'` with `{ sessionId, seq, byteLength }` and a new `session.entry` method: a bounded, chunked read of one entry's bytes under the [`session.read` verb](2026-12-01-remote-turn-policy.md#the-remote-verb-set), the same `maxBodyBytes`, the same chunking, the same connection reassembly budget, and a `maxEntryReadBytes` cap. It never resumes a session and never mutates one. Elision is per entry, so a page always makes progress and no remote read exceeds `maxBodyBytes`.

**Mobile links.** For remote consumers the host coalesces `session/event` frames as the desktop shell's response pipe does ([desktop response pipe](../../implemented/architecture/2026-10-04-desktop-response-pipe.md)): 16 KiB or 8 ms, with `assistant/chunk` merged in place. The relay applies per-device byte backpressure so the Host's iterators are throttled rather than a queue overrun, and an overflow carries a `resync-required` marker that the client honours with jittered backoff from 1 s to 30 s and a resync-only path.

Caps: `maxChunkBytes` 262 144, `queueFrames` 4 096, `queueBytes` 2 MiB. The host advertises them in `relay.register`; the relay refuses registration when a value falls outside the named steps: a chunk cap between 64 KiB and 1 MiB, a frame queue between 1 024 and 16 384, and a byte queue between 512 KiB and 8 MiB.

**Resume stores nothing at the relay.** Resume is what the shipped client already does: the generation fails, `Session.resync()` discards the staged window and reopens from the tail page, using `lastSeq` from `session/subscribed` as a gap check before pulling beyond the first page, with `beforeSeq` and `maxMessages` for older pages and `session.entry` or `session.attachment` for an elided entry. Pending `approval/requested` and `question/requested` frames replay with their original `rpcId`. The relay keeps a lease, a device binding, and quota counters, and no frames, so one recovery path covers a relay restart, a sleeping desktop, and an offline phone.

## Versioning

Two versions, both explicit. The outer `RELAY_PROTOCOL_VERSION` is `major.minor`, exchanged in `relay.register` and `device.attach` as `{ min, max }` ranges; a non-empty intersection selects the highest common minor, and an empty one refuses naming both. The inner envelope carries its own `v` from the first release, so a kind added later is skipped by an older peer under the session log's `ignorable` rule ([session log version mechanism](../../implemented/architecture/2026-08-10-session-log-version-mechanism.md)). Unknown outer types are fatal because the relay is the router; unknown inner kinds marked ignorable are skipped. The relay never parses a sealed payload, so payload skew is between host and device, and the relay's compatibility table covers the outer envelope alone. The inner version cannot downgrade a negotiated outer version.

## Push

Push carries no content. The payload is a sealed hint addressed to a per-device push key established at pairing, so the relay forwards bytes it cannot read. A plaintext category enum (`approval-requested`, `turn-finished`) is available only where a deployment writes `pushHint: 'category'` out, and the category then also reaches the push service. The client decrypts, shows that approval is needed, and reconnects for the real frame. Web Push with VAPID ships first: `vapid-public-key`, `vapid-private-key`, and `vapid-subject` are validated per-deployment Config generated by `shres-relay keygen`, rotatable with a 7-day overlap before the old key is refused, and never defaulted; a deployment without them has no push. The per-device push key rotates on re-pairing and every 90 days, and revoking a device deletes its subscription at the relay and drops its key. APNs and FCM follow as `relay/push` providers with their own per-deployment key material. Every push service, including the browser vendor's, sees push metadata even when the payload is sealed.
## Revocation

Revocation exists in three places, because theft happens away from the desktop:

- **Desktop**: delete the device record, call `relay.device.revoke`, and increment `pairEpoch` so frames from the old key fail authentication.
- **Account console**, reachable from any authenticated browser: `account.revokeDevice(deviceId)` and `account.blockHost(hostId)`. The relay drops the route, refuses the device token, deletes the push subscription, and reports `revoked` to the host connection. This is the path a user takes when the phone is gone and the desktop is off.
- **Host honouring**: a `revoked` report disables remote access for that device, or for the host on `blockHost`, even if the local record survived a crash, records it in the [audit log](2026-12-01-remote-turn-policy.md#approvals-and-audit), and raises a desktop notification.

Revoking or unpairing a device also deletes its private home on the desktop and its bundle cache on the phone.

## Client tracks

Both tracks run the user's own client build against a remote Host. `ClientTransportHooks` gains `fetch` (sealed and chunk-aware), `ownsHost: false` so `connection.isLoopback` stays false and privileged affordances disappear without new UI logic, and `remote: { hostId, deviceId, verbs, presence, track: 'web' | 'native' }`.

Booting the client needs more than a fetch hook: the boot graph the desktop injects as `window.__SHRES_BOOT__`, each composition's classic-script bundle at `/plugins/<id>/client.js?rev=`, source maps, the shell distribution's CSS and images, and the `GET /api/session.export` download. The desktop serves all of them because its protocol handler forwards every app-hostname request to the Host process, and each track reproduces that mapping over `asset` streams to the Host's existing handlers (`clientModules.fetchBundle` and the static distribution handler). On the web track a service worker intercepts those same-origin requests; on the native track the shell's scheme handler does.

### Web track: the page owns the session

The bootstrap page is the document for the whole session. It opens the socket, runs the handshake against the non-extractable static key, fetches the desktop's boot graph over the seal, and mounts the client in place without navigating away. The socket, the Noise CipherStates, and every session key live in that page and nowhere else. RPCs and downlinks go from the client straight to the carrier in the page.

The service worker is a fetch shim and holds no keys or session state. It intercepts same-origin subresource and download requests, forwards each to the page over a `MessageChannel` port, and streams the answer back. Browsers terminate idle service workers, and iOS does so aggressively, so a worker that owned the session would lose it constantly. The failure states are defined:

- **Worker terminated.** The browser restarts the worker on the next intercepted request. The new worker has no port, so it asks its controlling page for one through `clients.get()`; requests the terminated worker held fail, and the page retries the idempotent asset reads. The session is unaffected, because the worker never held it.
- **Page discarded** (a backgrounded tab or an evicted app). The socket and session keys are gone with it. The worker answers asset requests with `503 session-unavailable`, and the next page load runs a fresh handshake from the stored static key and resynchronizes from history. A pending approval or question replays on that resync.

An iOS prototype runs before the web track's milestone is scheduled, because page lifetime under backgrounding decides how often the user sees a reconnect.

**Bundles are cached by content hash.** The desktop answers a bundle request whose `rev` query equals the body's own SHA-1 as immutable, so the worker stores such bundles in Cache Storage keyed by `rev` after checking that the body hashes to it; source maps and other requests without a matching `rev` are not cached. The client bundle graph then crosses the relay once per version instead of once per cold start, and a cache hit skips the relay entirely. The cache is per origin and shared across pairings on the same device, which is safe because a hash names exactly one body, and it is cleared when the device is unpaired or learns it was revoked.

**The bootstrap is static and separately deployed.** `client/relay-bootstrap` builds a directory of static files: the bootstrap page, the worker, and the pairing landing page. The relay process never serves it in any deployment, because the relay parses untrusted multi-tenant traffic, and a parsing or routing defect in the process that also served the bootstrap would become an injection point into every phone's client.

### Native track: what the shell runs

The native shell's binary contains the shell itself, `relay/crypto`, `client/relay-transport`, the scheme handler, and the pairing screens. It is signed, updated only by a store or signed release, and composes no live-update or over-the-air code plugin, so no operator can change that code. The interface — the shell distribution and the plugin bundles — comes from the user's own desktop over the seal, authenticated by pairing, exactly as on the web track. The static key is a keystore item.

The native app pairs through its in-app scanner reading the non-URL payload, so the pairing secret never passes through a web origin. The operator can therefore substitute nothing on the phone, at pairing or after it: the carrier is in the signed binary, the secret reaches only that binary, and the interface comes from the user's own machine. That combination is what supports a trust-strangers claim for a hosted instance.

Loading an interface from the user's desktop into a store-distributed app meets App Store Review Guideline 2.5.2, which forbids an app to download or execute code that introduces or changes its features, and comparable store policies. The native track's milestone is not scheduled until a distribution review settles that question. If the review refuses this design, this note is revised before the milestone, because bundling the interface into the binary changes which code the phone runs and what the trust statement says.

### What each track guarantees

The relay's guarantees are identical on both tracks: it routes opaque bytes, holds no key, and can deny service or observe metadata. What differs is who can change the code on the phone.

The web track trusts whoever serves the bootstrap. No browser mechanism pins it: a service worker is fetched from the network on navigation and re-checked at least daily, an existing worker cannot veto its successor, and the navigation document belongs to that origin too. Code served there can use the device's static key handle to run its own handshake, read plaintext, and drive the desktop with the device's grants. A self-hoster who serves both the relay and that origin trusts themselves and has the boundary this design intends; a user of a hosted instance trusts its operator. Separating the relay and bootstrap hostnames reduces cookie and same-origin exposure and nothing more.

The native track removes that trust: what the operator could substitute on the web track is in a signed binary or comes from the user's own desktop.

## Deployment

**Minimal self-host.** `pnpm add -g @shres-code/shres-code-relay`, then `shres-relay serve --config ./relay.yml`: one process, one SQLite file under `$SHRES_HOME/relay/relay.db`, `identity: static`, `presence: local`, push optional, keys from `shres-relay keygen`. Config is validated at load: `publicUrl` must be `https` or `wss` unless `allowInsecureTransport: true` is written out, a missing `registrationSecret` under `identity: static` fails the load, `allowedOrigins` must be non-empty, and every limit is explicit. A `docker compose` file beside `docs/user/self-host-relay.md` puts a TLS terminator in front of the relay and serves the bootstrap's static directory from that terminator on its own hostname.

**What a hosted deployment needs.** The concrete plan is deployment-specific and lives outside this repository; a hosted deployment needs:

- **Compute.** One relay replica at launch, digest-pinned, behind a TLS-terminating edge that proxies WebSocket upgrades; the heartbeat and lease sit inside a typical idle timeout of about 100 seconds. A rollout drains by refusing new attaches, closing host sockets, and exiting inside the grace period.
- **State.** `relay/store` on Postgres; presence stays `local` until cross-replica routing ships.
- **Bootstrap.** A separate static deployment serving the bootstrap directory on its own origin, with no secrets and no egress, rolled independently of the relay.
- **Origins.** One origin for the protocol endpoint, one for the bootstrap, and one for the account console.
- **Console authentication.** Exactly one component establishes the console's browser session — an OIDC reverse proxy in front of the console origin with the application validating its confidential client, or an edge access product with application-side token verification — and the deployment plan names which.
- **Identity.** Any OIDC issuer, with a public desktop client (authorization code and PKCE; the private-use scheme redirect, plus the loopback redirect for builds without the scheme) and a confidential console client whose secret comes from the deployment's secret store.
- **Push.** VAPID keys per deployment; absent keys mean no push.
- **Limits and observability.** All quotas, caps, and reassembly budgets are application Config, because an edge rate-limit rule is neither guaranteed to exist nor kept in version control. Metrics expose connection and presence counts, refusals by reason, bytes per tenant, stream terminations, reassembly failures, and remote-turn tool refusals; the debug endpoint is never routed publicly.
- **Product policy.** `requireReadConfinement: true`, the default [remote-turn policy](2026-12-01-remote-turn-policy.md), workspace scope chosen at pairing, and a support statement that desktops need a backend that confines reads and IPC (macOS, and Linux with bwrap). A hosted instance does not serve outside users before the remote-turn policy ships.
- **Bandwidth.** Every byte crosses the hosting network twice, once from the phone and once to the desktop. The instance stays invite-only, with the bandwidth quota and acceptable-use terms in place, until that cost is measured.

## Threat model

| Attacker | Capability | Mitigation and residual |
|---|---|---|
| Relay operator, or a compromise of the relay, its pipeline, or its edge | Routes, drops, reorders, duplicates, refuses; sees metadata | Frames are sealed under keys it never holds, so it cannot read or forge session traffic. It can deny service |
| Whoever serves the web track's bootstrap | Serves code into every web-track phone at any worker update; reads the web-track pairing fragment | No browser mechanism prevents it; this is the web track's operator trust. Such code acts as each paired device on every desktop paired through that origin, bounded by the [remote-turn policy](2026-12-01-remote-turn-policy.md#threat-model) and never reaching the privileged plane. The native track removes this attacker, including at pairing |
| Malicious relay during pairing | Key substitution | The pairing secret never reaches the relay; per-direction pairing keys; the SAS hashes the full transcript including both statics and needs explicit numeric confirmation |
| Malicious relay after pairing | Injecting, replaying, or replaying handshake message 1 | KK authenticates both statics; message 1 has an empty payload and a bounded replay cache; no application frame before the split, and the host sends nothing until a device transport frame verifies |
| Network attacker on either leg | Observation, tampering | TLS plus Noise inside it |
| Another hosted tenant | Enumerating ids, cross-tenant routing | Every store statement carries the authenticated account subject; ids are opaque and account-scoped; foreign ids answer as nonexistent |
| Script on another hostname | Opening a socket to the relay | The relay checks the upgrade `Origin` in addition to the device token; separate hostnames keep cookies and storage apart |
| Leaked QR screenshot or link | Pairing inside the 120 s window | One claim per pairing id, delete-first consumption, a 32-entry cap, SAS confirmation; the native form is not a URL, and the web form's secret rides in the fragment, never in a request |
| A paired device, or code acting as one | Drives the desktop | Owned by the [remote-turn policy's threat model](2026-12-01-remote-turn-policy.md#threat-model) |
| Thief with the phone's storage | The static private key | It survives only as a non-extractable handle or a keystore item; extracted bytes allow impersonation until revocation and do not open recorded traffic. Storage extraction plus a live session reads plaintext |
| Stolen desktop | The keychain item, an unlocked session | Keystore protection decides; identity rotation invalidates every device; `disable remote access` closes the socket |
| Supply chain | A forged AEAD build, a modified image, a substituted bootstrap | The wasm is pinned, hashed, and imported only by `relay/crypto`; the image is digest-pinned; the bootstrap is the web track's operator trust and is absent from the native track, which also composes no over-the-air update plugin |
| Abuse: bandwidth, socket floods, reassembly, pairing brute force | Hosted egress, memory, sockets | Per-account socket, handshake, frame-rate, byte-rate, and monthly-byte limits plus per-connection reassembly and open-body caps, all enforced in the application |
| Version-downgrade attacker | Forcing a weaker protocol | Range intersection with no fallback; the inner version cannot downgrade the negotiated outer version |

**Visible to the relay.** Routing ids (account subject, host id, device id), connection and presence timestamps, peer addresses, per-frame lengths at bucket granularity, frame counts, inter-arrival timing, quota counters, the host's read-confinement level, and the phone's push endpoint. Stream ids and message kinds are inside the seal.

**Metadata it can still infer.** Typing cadence and turn length from frame timing and burst shape; approval latency from the gap between request and answer; session switches from stream open and close patterns; token-stream rate from downlink cadence; and, for a small message, its bucket. Padding removes exact sizes, not timing.

**Stored.** Accounts; host registrations with key fingerprint, protocol range, and last seen; device registrations with host binding, label, pairing and revocation times, pairing epoch, and push endpoint and key id; presence leases; quota counters; and, only when `abuseLog` is enabled, connection records with address and reason kept seven days. No message, ciphertext, session, workspace path, workspace scope, or prompt; the scope lives in the desktop's device record. No telemetry by default: aggregate counters only, and product telemetry stays the opt-in `session-telemetry` setting.

## Phased plan

| Milestone | Ships | Proof |
|---|---|---|
| **M0 Protocol and crypto** | `relay/protocol`, `relay/crypto`, `docs/protocols/relay-v1.md`, a repository check rejecting deployment literals in these packages | The upstream Noise vectors reproduced before any house vector; both-direction seal and open; a replayed message 1; an application frame before the split; the host's silence until a device frame verifies; a duplicate stream id; the rekey boundary; a rehandshake cutover; padding buckets; SAS derivation; chunk reassembly of a truncated body; the two-track trust statement in the protocol document. An external crypto review gates freezing M0 |
| **M1 Connector, local relay, pairing** | `relay/store` sqlite, `relay/presence` local, `relay/server` with the upgrade `Origin` check and the read-confinement requirement, `apps/relay`, `host/relay-link`, the desktop's private-use scheme registration, pairing with both QR forms | A real-composition end-to-end test with a local relay and a real desktop-host child: pair a headless client, complete a full handshake, drive `session.prompt`, and match the local transcript with a keyless snapshot; a second client proving the direction keys differ; an `Origin` mismatch refused; an unconfined host refused with `read-confinement-required` |
| **M2 Remote-turn policy** | Everything the [remote-turn policy](2026-12-01-remote-turn-policy.md#proposal) lists | That note's acceptance criteria, all refusal tests through the real executor on real Seatbelt and bwrap backends |
| **M3 Web track client** | `client/relay-bootstrap`, `client/relay-transport`, the page-owned session with the worker shim, content-hash caching, the `session.entry` read | A browser smoke that installs the bootstrap from a static server against a local relay, pairs through the in-app scanner with the web form, boots the full graph from the Host's bundles, streams a turn, downloads an export, renders an elided text entry through `session.entry`, survives a worker termination without a new handshake, reports `session-unavailable` after a page discard and recovers on reload, and serves a second boot from Cache Storage without contacting the relay |
| **M4 Desktop surface** | `client/ui-remote-access`: enable, the track choice and QR with SAS confirmation, device list with workspace scope and grants, session sharing with its prompt, the consequence copy, revoke, audit view, and the selected backend's `confines` report | Component specs, a snapshot replay of the Settings page, and a recorded demonstration from the real build |
| **M5 Push, kill switch, packaging** | `relay/push` webpush, `relay/account`, `apps/relay-console`, `shres-relay keygen`, image publication, the bootstrap's static build artefact, self-host documentation | A container smoke in CI; a console test that revokes a device the relay and then the host both honour; documentation gates; a self-host quickstart executed by CI |
| **M6 Hosted deployment** | One relay replica with local presence, `relay/store` postgres, the separate bootstrap deployment, the account console, quotas, metrics | The runbook executed end to end; a restart drill proving a single-replica restart costs a reconnect and no message; quota exhaustion answering `quota-exceeded`; a kill-switch drill with the desktop powered off; a bootstrap rollout leaving the relay untouched and the reverse |
| **M7 Native track** | `apps/mobile`, signing and reproducibility documentation | Scheduled only after the distribution review; pairing from the non-URL payload through the in-app scanner; two clean builds producing byte-identical binaries; keystore-backed X25519 on both platforms as a prototype item, because Android keystore XDH needs API 31 and the iOS keychain key is software since the Secure Enclave is P-256 only; the M3 smoke re-run inside the shell; a build test asserting no live-update plugin is composed |
| **M8 Cross-replica routing** | `relay/presence` postgres, lease-carried replica addresses, the internal dial with a shared deployment secret, the lease-owner check | A failover drill that kills the replica holding a host socket; a stale-lease drill where a restarted process inherits an address and refuses a lease naming another replica id |

M0 blocks everything. M1 and M2 then run in parallel against frozen bytes; M3 follows M1's framing and M2's admission table; M4 follows M2's verb table; M5 follows M1; M6 follows M2 and M5, so no hosted instance serves outside users without the remote-turn policy; M7 waits for its distribution review; M8 waits until one replica is measured as insufficient. Prototypes run alongside M0 and M1 and report before M3 is scheduled: page lifetime under backgrounding and worker restart on iOS, `CryptoKey` survival in IndexedDB, streaming a multi-megabyte asset through the worker, camera scanning inside an installed web app, and Web Push to an installed app. A failure moves work between tracks; it does not change the relay.

## Open decisions

**The client trust model is the user's decision.** No browser mechanism pins code, so this note states two tracks rather than choosing one silently.

| Track | What it guarantees | What it costs |
|---|---|---|
| **Web** (bootstrap and worker from a static origin; interface and plugin bundles from the desktop over the seal) | Confidentiality and integrity of session traffic against a compromised relay; the phone runs the desktop's own composition; nothing against the origin that serves the bootstrap. A self-hoster who serves both trusts themselves | Nothing beyond the existing web build; the fastest route to a usable product |
| **Native** (signed shell with crypto and carrier; interface from the desktop over the seal; no over-the-air code) | Everything the web track gives, plus protection against the operator: nothing on the phone is operator-served, and the static key is a keystore item | A signing channel, reproducible builds, a slower release loop, the distribution review, and the platforms' push and backgrounding limits |

Recommendation: ship the web track first with the boundary stated in user-facing copy — "you are trusting the site that served this app; to remove that trust, run your own relay or use the native app" — and schedule the native track as the configuration that supports a trust-strangers claim for a hosted instance. Shipping only the native track is legitimate and changes the schedule, not the relay design.

**Relay runtime.** TypeScript on Node as a Cordis package: one language shares the wire types between relay, host, and client, and config validation, settings, and logging already exist. Revisit past roughly 10 000 sockets.

**Session visibility** is the other decision for the user, recorded in the [remote-turn policy](2026-12-01-remote-turn-policy.md#open-decisions).

**Hosted sign-up.** Invite-only at launch, with accounts created by an administrator, public self-registration disabled, and terms of service and an acceptable-use policy stating the bandwidth quota and abuse contact. Open sign-up waits until M6's quota and abuse tooling has run.
## Alternatives considered

**Opening a port on the desktop.** Exposing `/api` to the network with authentication added would put a single-user service with the desktop user's reach on the internet and require NAT traversal or port forwarding from every user. An outbound connection to a relay removes the inbound port and the NAT problem together.

**The service worker owning the session.** A worker that held the socket and keys would survive a page reload, but browsers terminate idle workers, iOS especially, so the session would drop on every termination and the keys would have two owners. The page owns the session and the worker only forwards.

**The relay process serving the bootstrap.** One process is simpler to deploy, and it puts the code every phone runs in the process that parses untrusted multi-tenant traffic. A static deployment with no secrets and no egress is a smaller target and rolls independently.

**One QR form for both tracks.** A single https link is simpler, and a native-track user who scans it with the system camera hands the pairing secret to the bootstrap origin, which can pair its own key and show the matching digits in a browser tab. The native form is not a URL, so it reaches only an in-app scanner.

**An app-claimed universal link for native pairing.** A link the app claims through the platform's association file opens the app without a scanner, and when the app is not installed the same link opens the bootstrap origin in a browser, which reads the fragment. The non-URL payload has no such fallback.

**A native shell with the interface bundled.** Bundling the interface into the binary would satisfy store rules on downloaded code most simply, and it would make the phone run the release's interface rather than the desktop's own composition, so plugins composed on the desktop would be missing on the phone. The design keeps one statement — the binary carries crypto and carrier, the desktop serves the interface — and revisits it only if the distribution review refuses it.

**Relay-side replay buffer instead of history resume.** A per-stream buffer at the relay would shorten a reconnect, and it accumulates ciphertext in the one place that must hold none, spends quota on retransmission, and duplicates a recovery path the client already implements.

**Noise IK or a bespoke handshake instead of KK.** IK saves nothing here because pairing already gives both parties both static keys, and KK authenticates both on every attach. A bespoke X25519 and XChaCha frame-key schedule would re-implement the transport phase the Noise specification defines, with no published vectors to check it against.

**Per-stream keys instead of Noise CipherStates.** Deriving a key and nonce prefix per stream duplicates what `Split()` already provides per direction, and it turns a stream-id reuse bug into nonce reuse rather than a demultiplexing error.

**Multiple relay replicas from the first hosted release.** Cross-replica routing needs lease ownership, an internal authenticated dial, a stale-lease check, and a network rule for the dial port. Because resume is history-based, a single replica's restart costs a reconnect, so multi-replica routing waits for evidence that one replica is insufficient.

**A message broker for presence.** A broker would route presence without database polling, but a broker without per-client authentication would let any admitted workload publish presence or route subjects. Postgres leases keep the trusted state in the database the relay already owns.

**Two gates on the account console.** Combining an OIDC reverse proxy with an edge access product creates two browser sessions and no answer to which one authenticated a request. One gate is chosen, and the deployment names it.

**A device-code grant instead of PKCE for desktop sign-in.** The device grant needs no redirect at all, and it needs extra identity-provider configuration and a code-entry step on every sign-in. PKCE with a private-use scheme binds no socket on packaged builds, and the loopback redirect covers the rest.

**One client track instead of two.** A web-only design is the fastest path and cannot support a trust-strangers claim, because the operator serves the code. A native-only design supports that claim and delays everything behind a distribution channel. Two tracks around one client build let the web track ship while the native track settles its distribution question.

## Acceptance criteria

- A fresh installation that never enables remote access opens no relay connection, asserted by observing connection attempts rather than reading configuration.
- A packaged desktop signs in through its private-use scheme without binding a socket.
- Pairing completes only when the desktop confirms the displayed digits; a mismatched SAS is refused, the pairing id is consumed, and no device record is written. The native app pairs from the non-URL payload; a web-form link opened in a browser tab generates no key and clears its fragment.
- `relay/crypto` reproduces the published Noise vectors and the house vectors for both directions in CI, and a build whose wasm hash differs fails to load. The host sends no application frame before a device transport frame verifies.
- A relay with `requireReadConfinement: true` refuses a host registering as unconfined with `read-confinement-required`.
- The account console revokes a device while the desktop is powered off, and the desktop honours the revocation on its next connection.
- The web track boots the full client graph from the Host's bundles, keeps its session across a worker termination, reports `session-unavailable` after a page discard, and serves a second boot from Cache Storage without contacting the relay.
- The relay image serves only the protocol endpoint and health probes, and the bootstrap builds as a static directory.
- M0 publishes the wire protocol, the vectors, the two-track guarantees, and the metadata statement as a protocol reference document, so a third-party host, relay, or client can be checked against it.

## Risks

The web track's operator trust is the design's honest limit, at pairing and after it. A hosted instance that serves the bootstrap can serve different code at any update and reads the web-track pairing fragment, and user-facing copy must say so, or the feature's central claim becomes false. The native track removes it, and its distribution question is open until the review settles it.

The service-worker boot path is the likeliest iOS failure, and page lifetime under backgrounding decides how often a user reconnects. The fallback is the native track, already on the plan.

A single replica is a single point of failure: a restart reconnects every paired device at once, and each reconnect refetches history. The kill switch depends on the relay being reachable, while the desktop's own `disable remote access` does not.

Every byte of hosted traffic crosses the hosting network twice; an instance stays invite-only until that cost is measured.

The implementation is large for an unbuilt feature: a protocol, a crypto module, a page-hosted carrier with a service-worker shim, a native shell, and a relay, on top of the [remote-turn policy](2026-12-01-remote-turn-policy.md). Noise implementation errors are contained by the upstream vectors and the external review that gates M0.
