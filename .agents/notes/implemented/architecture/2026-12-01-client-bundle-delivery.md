# Agent Note: Client plugin bundles ship minified and content-addressed

Status: implemented

## Problem

The renderer parses every client plugin bundle at each launch, and the served graph was sent unminified. Nothing about that delivery invited reuse either: the bundle route answered `cache-control: no-cache` with no validator, so a browser could not revalidate a bundle and had no valid entry to hang a V8 code cache on.

## Decision

[clientConfig](../../../../packages/client/tsdown.client.ts) minifies the browser bundle (`compress` plus identifier mangling with `keepNames`). Names stay because cordis labels plugins by their function or class name, and those labels reach the plugin list users read. Source maps stay: plugin code is fetched outside any bundler's module graph, so the bundle's own map is the only way to read a stack trace from it.

[ClientModuleRegistry](../../../../packages/client/modules/src/index.ts) serves each bundle with a strong `etag` — the body's own sha1 rev, the same value the boot graph puts in the bundle URL — and answers a matching `if-none-match` with an empty 304. A request whose `rev` query equals that hash names exactly these bytes, so it is answered `public, max-age=31536000, immutable`; every other request (a page from before a rebuild, a source map, which carries no rev) keeps `no-cache` with the same validator. A 304 is only ever an answer to a request that already carried the matching validator, so neither carrier can hand an empty body to a script that holds nothing. Both carriers share the decision: the web route and `fetchBundle`, the face the desktop host forwards to.

## Alternatives considered

**Mangle names for the last few percent.** Plugin labels would come from minified identifiers, so the Plugins UI and the Loader's diagnostics would show `t`, `n`, and `e` where a user expects the plugin's name.

**Drop source maps from the shipped bundle.** They are the only source of readable stack traces for code that never enters the app's module graph; the maps are fetched on demand and cost nothing at boot.

**Mark every bundle response immutable.** The URL is not content-addressed on its own; only the rev query makes it so, and a bundle rebuilt under a stale page would then be pinned for a year.

**Reuse the graph row's rev instead of hashing the served bytes.** The graph rev is per entry name, while both carriers resolve a bundle by path (and the source map has no rev at all); hashing the bytes that are actually served is the same work the activation pass already did and needs no lookup.

## Consequences

The served plugin graph is 2,233,883 bytes, 541,772 of them gzipped. Booting the built graph in a browser (`apps/web/tests/built-boot.snapshot.ts`) exercises it end to end. Minification runs inside `pnpm run build`: once per build, never per launch, and a broken bundle fails there rather than at boot.

The validators are answered by both carriers, which is what the package tests pin. Whether Chromium's network stack revalidates or reuses a response served through `protocol.handle` on `shres-app://` is **unverified**: the check needs a window server, and the desktop could not be launched in the environment this landed from. If it does revalidate, a repeat launch answers 48 conditional requests with 304s and keeps the code cache entries beside them; if it does not, the desktop keeps the minification saving and the HTTP carriers keep the caching.
