# Agent Note: Client plugin bundles ship minified and content-addressed

Status: implemented

## Problem

The renderer parses every client plugin bundle at each launch: 48 bundles totalling 4,156,116 bytes of unminified JavaScript, plus 6.6 MB of source maps. Nothing about that delivery invited reuse either. The bundle route answered `cache-control: no-cache` with no validator, so the browser could not revalidate a bundle, and the `shres-app` scheme's `codeCache` privilege had nothing valid to attach a V8 code cache entry to — every launch re-read, re-parsed, and re-compiled the whole graph.

## Decision

[clientConfig](../../../../packages/client/tsdown.client.ts) minifies the browser bundle (`compress` plus identifier mangling with `keepNames`). Names stay because cordis labels plugins by their function or class name, and those labels reach the plugin list users read. Source maps stay: plugin code is fetched outside any bundler's module graph, so the bundle's own map is the only way to read a stack trace from it.

[ClientModuleRegistry](../../../../packages/client/modules/src/index.ts) serves each bundle with a strong `etag` — the body's own sha1 rev, the same value the boot graph puts in the bundle URL — and answers a matching `if-none-match` with an empty 304. A request whose `rev` query equals that hash names exactly these bytes, so it is answered `public, max-age=31536000, immutable`; every other request (a page from before a rebuild, a source map, which carries no rev) keeps `no-cache` with the same validator. Both carriers share the decision: the web route and `fetchBundle`, the face the desktop host forwards to.

## Alternatives considered

**Mangle names for the last few percent.** Plugin labels would come from minified identifiers, so the Plugins UI and the Loader's diagnostics would show `t`, `n`, and `e` where a user expects the plugin's name.

**Drop source maps from the shipped bundle.** They are the only source of readable stack traces for code that never enters the app's module graph; the maps are fetched on demand and cost nothing at boot.

**Mark every bundle response immutable.** The URL is not content-addressed on its own; only the rev query makes it so, and a bundle rebuilt under a stale page would then be pinned for a year.

**Reuse the graph row's rev instead of hashing the served bytes.** The graph rev is per entry name, while both carriers resolve a bundle by path (and the source map has no rev at all); hashing the bytes that are actually served is the same work the activation pass already did and needs no lookup.

## Consequences

The served plugin graph drops from 4,156,116 to 2,233,883 bytes (−46%; gzip −39%) with the same behaviour, verified by booting the built graph in a browser (`apps/web/tests/built-boot.snapshot.ts`). A repeat launch revalidates 48 bundles with 48 conditional requests that answer 304, and the browser keeps the code cache entries that go with them. Minification runs inside `pnpm run build`: a bundle is minified once, not per launch, and a build failure surfaces there rather than at boot.
