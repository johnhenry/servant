# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project will adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) once it reaches 1.0.0.

## 0.3.1 (2026-12-25)

### Fixed

- A WebSocket upgrade whose URL cannot be parsed, or a WebSocket protocol
  error, is now reported as an `error` event instead of ending the process.
- A route handler or `fetch` listener that produces something other than a
  usable `Response` (including `Response.error()` or an already-read body) now
  gets the client a `500` instead of ending the process.
- A `{ handleEvent }` object `fetch` listener, or any `websocket` listener,
  that throws or rejects no longer ends the process. The request gets an error
  response; the socket is closed with code `1011`.
- `start()` now rejects when the server cannot listen (e.g. `EADDRINUSE`)
  instead of ending the process.
- `start()`'s `url` brackets IPv6 addresses (`http://[::1]:port/`).
- `stop()` now closes open WebSockets (code `1001`, disconnected after one
  second) instead of waiting on them indefinitely.
- README: `use()` does not run for WebSocket upgrades; removed the mention of
  a `urlpattern-polyfill` fallback.

### Changed

- `toWebRequest()` now comes from `@johnhenry/webwire` instead of
  `@johnhenry/leserve@0.0.0`. One visible difference: on an HTTPS server,
  `request.url` now starts with `https:`.
- `theres-waldo` is no longer a runtime dependency (the demo no longer uses
  it), and `leserve` is only a development dependency.

## 0.3.0 (2026-09-27)

### Fixed

- **`start()` no longer binds every network interface by default
  ([#6](https://github.com/johnhenry/servant/issues/6)).**
  `server.listen(options.port, callback)` — no host argument — is Node's
  own "bind everything" form; a `servant` server was always reachable from
  the whole LAN, not just the machine running it, with no way to opt out.
  `start()` now takes `options.hostname` (default `"localhost"`, matching
  `@johnhenry/leserve`'s `serve()` option of the same name) and passes it
  to `server.listen(port, hostname, callback)`; `"0.0.0.0"`/`"::"` is still
  available as an explicit opt-in. Found while hardening ORRERY's optional
  Node companion.

### Added

- **`start()`'s resolved value now exposes the actual bound address**, not
  just the server's index. It resolves to `{ index, port, hostname, url }`
  — `port`/`hostname` are read back from `server.address()` (so `port: 0`,
  an OS-assigned ephemeral port, resolves to the real port), and `url` is
  those two pre-formatted as `http(s)://hostname:port/`. `"start"` events
  gained the same `.hostname`.

### Changed (breaking)

- **`stop()` still accepts a bare index (for anyone who saved one from
  0.2.0 or earlier), but the documented/expected argument is now the
  object `start()` resolves to.** `stop(indexOrServer)` reads `.index` off
  an object argument, or uses a non-object argument directly as the index,
  so both forms keep working.

## 0.2.0 (2026-09-26)

### Fixed

- **A `"fetch"` listener that does any `await` before calling
  `respondWith()` is now honored, instead of losing the race to servant's
  own built-in 404 fallback ([#4](https://github.com/johnhenry/servant/issues/4)).**
  `target.dispatchEvent(fetchEvent)` at `start()`'s dispatch site only
  invokes listeners synchronously and returns immediately -- it never
  waited for an async listener's returned promise, so the dispatch site
  checked `fetchEvent.response` before an async listener had gotten past
  its first `await` to actually call `respondWith()`. `FetchEvent` now
  collects every async listener's returned promise (via a new
  `waitFor()`, populated by the `addEventListener("fetch", ...)` wrapper)
  and a new `settle()` awaits all of them -- plus resolves `.response`
  itself if it was set to a `Promise<Response>` rather than a `Response`
  -- before the dispatch site reads `.response`/`.error`. Matches real
  service-worker semantics, where `respondWith()` may be handed a promise
  directly and the dispatcher waits on it.

### Added

- **`WebSocketEvent` now carries `.request`** (the handshake converted to a
  real `Request` via the same `toWebRequest()` every other event already
  uses), alongside the existing `.socket`. Previously a `"websocket"`
  listener had no way to read the connecting page's `Origin` at all --
  found while writing this package's own Security Model section, which
  had to describe that gap as a real, unclosed one rather than something
  a consumer could work around. `event.request.headers.get("origin")` is
  now available for anyone who wants to reject cross-site connections;
  servant still enforces nothing by default, matching its "thin wrapper"
  design.

## 0.1.0 (2026-09-19)

### Changed (breaking)

- **Raised `engines.node` to `>=26.0.0`** (was `>=18.19`). Found while
  building the `EventTarget`/`URLPattern` conformance work below: `Event`/
  `EventTarget`/`CustomEvent` have been real Node globals for years, but
  `ErrorEvent` is genuinely recent -- confirmed directly still missing on
  Node 24, only landing as a real global on Node 26. Targeting 26+ let
  every one of these ship as a plain native-global usage with no fallback
  code or polyfill dependency anywhere in this package.
- **`route`'s path matching now uses the native `URLPattern` global**
  directly (no `urlpattern-polyfill` dependency -- Node 26 has it
  natively, confirmed directly), replacing a hand-rolled colon-parameter
  splitter. `URLPattern` is also on the WinterTC Minimum Common Web API's
  required list.
- **`addEventListener`/`removeEventListener` are now the real, standard
  `EventTarget` methods, not wrappers around an internal `EventEmitter`.**
  Motivated by the [WinterTC Minimum Common Web
  API](https://min-common-api.proposal.wintertc.org/), which requires
  `EventTarget`/`Event`/`CustomEvent`/`ErrorEvent` as globals every
  conformant server-side runtime exposes -- all four are real, native Node
  globals on this package's engines floor (see the `engines.node` bump
  above), so this was a real, fixable gap, not a missing platform feature.
  Every listener now receives a real `Event` (or a real
  standard subclass) instead of a plain object or bare value:
  - `"error"` listeners now receive a real `ErrorEvent` (`.message`,
    `.error` holding the original thrown value) instead of the raw
    `Error` directly.
  - `"start"`/`"stop"` listeners now receive an `Event` with `.index`/
    `.port` instead of a plain `{index, port}` object -- destructuring
    (`({index, port}) => ...`) still works unchanged, since those are
    still own properties, just now on a real `Event` instance.
  - `"websocket"` listeners now receive an `Event` with `.socket` (the
    `ws` library socket) instead of the raw socket directly.
  - `"fetch"` listeners are unchanged in shape -- `.request`/
    `.respondWith()` already worked this way; the object handed to the
    listener is now a genuine `FetchEvent` instance instead of a plain
    object carrying the same two members.
  - `emit(name, ...args)` is now `emit(name, detail)`, dispatching a real
    `CustomEvent`; listeners read the payload via `event.detail` instead
    of receiving it as a direct argument.

  A real semantic difference from `EventEmitter` had to be handled
  carefully: `EventTarget#dispatchEvent()` does **not** propagate a
  synchronously-thrown listener exception to its caller the way
  `EventEmitter#emit()` does -- confirmed directly, a throwing listener
  crashes the process on the next tick instead, with `dispatchEvent()`
  itself returning normally. Without accounting for this, a throwing
  `"fetch"` handler would have crashed the whole server instead of
  producing the clean 500 response it always has. `"fetch"` listeners are
  now wrapped (transparently, at `addEventListener("fetch", ...)`
  registration) to catch a synchronous throw and surface it back to
  `start()`'s own dispatch site, which re-throws it inside its existing
  try/catch -- every other event name goes through the real, unmodified
  `EventTarget` methods.

- Existing `route(method, "/hello/:name", handler)` registrations need no
  syntax changes from the `URLPattern` switch above -- `:name` is valid
  `URLPattern` syntax too -- but **the handler signature changed**:
  `route`'s handler and `use`'s middleware both now receive `(request,
  ctx)` instead of `(request, params)` / `(request, response)`
  respectively. `ctx` is `{ params,
  state, remoteAddress, raw }`, matching `leserve`'s own `serve()` context
  shape for consistency across the family; `use`'s old second argument
  (`response`) was already dead in practice -- the middleware loop
  `break`s the instant one middleware returns a `Response`, so no later
  middleware ever actually observed a prior one's result.

  Deliberately **not** adopting a Cloudflare-Workers-style `(request, env,
  ctx)` three-argument signature: `env` is a real concept there (runtime-
  injected bindings -- KV namespaces, secrets, service bindings) with no
  equivalent in this Node-based server; adding an unused `env` parameter
  would copy the shape of that convention without the substance behind
  it.

## 0.0.0 (2026-09-19)

Initial release. `servant` is extracted from
[`leserve`](https://github.com/johnhenry/serve-cold)'s `controls.mjs` and
`event.mjs`: a self-contained, event-driven HTTP/HTTPS server (its own
`http`/`https` server loop, its own `WebSocketServer`, its own
middleware/route arrays, and an `EventEmitter`-based
`addEventListener`/`removeEventListener` API with a service-worker-style
`fetchEvent.respondWith()` fallback) that had been living alongside
`leserve`'s actively-maintained `serve()` implementation in the same
package despite sharing nothing with it except the Node
`IncomingMessage` → Web `Request` conversion (`leserve/node-request`).

`leserve`'s own README and CHANGELOG had already been framing this as a
"separate, incompatible" API distinct from the recommended `serve()` for
several releases; this package makes that split real at the package
boundary instead of just the documentation.

Behavior is unchanged from `leserve@0.0.0`'s `controls.mjs`/`event.mjs` —
this is a pure extraction, not a rewrite. `leserve` is a real (non-optional)
dependency on the published `@johnhenry/leserve`, not a `file:` path --
`servant` genuinely can't function without `leserve/node-request`, so this
was never meant to be optional the way `servable`'s peer dependency on
`leserve` is.
