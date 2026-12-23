# servant

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fservant.svg)](https://www.npmjs.com/package/@johnhenry/servant)
[![CI](https://github.com/johnhenry/servant/actions/workflows/ci.yml/badge.svg)](https://github.com/johnhenry/servant/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fservant.svg)](LICENSE)

Full documentation: [opensource.johnhenry.me/servant](https://opensource.johnhenry.me/servant/)

A self-contained, batteries-included HTTP/HTTPS server for Node.js with
built-in routing, middleware, and WebSocket support, dispatched through a
service-worker-style `addEventListener("fetch", ...)` API (see
[WinterJS](https://github.com/wasmerio/winterjs)).

`servant` owns its own raw `http`/`https` server loop, its own
`WebSocketServer` wiring, and its own middleware/route arrays — it doesn't
interoperate with any other server in this family (don't `start()` a
`servant` server alongside another and expect them to share middleware or
state). See [Family](#family) below for the one real dependency it does
have, and [`CHANGELOG.md`](./CHANGELOG.md) for how this package came to
exist, if you're curious.

## Installation

```bash
npm install @johnhenry/servant
```

## Usage

```javascript
import "@johnhenry/servant/event";
import { start } from "@johnhenry/servant";

start({ port: 3000 });

addEventListener("fetch", (event) => {
  event.respondWith(new Response("Hello, World!", { status: 200 }));
});
```

See [`demo/`](./demo) for a working example — run it with `npm run demo:events`; see [`demo/README.md`](./demo/README.md) for what it shows.

## API

### `addEventListener` / `removeEventListener`

Imported as a side effect from `@johnhenry/servant/event` — importing that
module attaches `addEventListener`/`removeEventListener` onto `globalThis`.
These are the **real, standard `EventTarget` methods** (see the [WinterTC
Minimum Common Web API](https://min-common-api.proposal.wintertc.org/),
which requires `EventTarget`/`Event`/`CustomEvent`/`ErrorEvent` as globals
every conformant server-side runtime exposes) — not wrappers around an
internal `EventEmitter`. Every listener receives a real `Event` (or a real,
standard subclass), not a plain object:

| Event     | Handler receives                                                      |
| --------- | ------------------------------------------------------------------------ |
| fetch     | A `FetchEvent` — `.request` (the `Request`), `.respondWith(response)`    |
| start     | An `Event` with `.index`, `.port`, `.hostname` (the actual bound address) |
| stop      | An `Event` with `.index`                                                |
| error     | A real `ErrorEvent` — `.message`, `.error` (the original thrown value)   |
| websocket | An `Event` with `.socket` (the `ws` library socket)                     |

A `fetch` or `websocket` listener may be a function or a `{ handleEvent }`
object, sync or async. If it throws or rejects, an `error` event is
dispatched and the server keeps running: a `fetch` request gets an error
response, and a WebSocket is closed with code `1011`. Protocol errors from
`ws` on a connected socket are reported as `error` events too.

`emit(name, detail)` dispatches a real `CustomEvent`; listeners read the
payload via `event.detail`.

### `start(options)`

Starts an HTTP (or, with `options.https`, HTTPS) server and returns a
Promise that resolves to `{ index, port, hostname, url }`:

- `index` — this server's index, for `stop()`.
- `port` — the actual bound port (useful when `options.port` was `0`, an
  OS-assigned ephemeral port).
- `hostname` — the actual bound address (from `server.address()`), not
  merely an echo of `options.hostname`.
- `url` — `hostname` and `port` pre-formatted as `http(s)://hostname:port/`,
  with an IPv6 address in brackets (`http://[::1]:3000/`).

The Promise rejects if the server cannot listen (for example `EADDRINUSE`).

```typescript
type ServerOptions = {
  port: number;
  /** Default: `"localhost"`. Matches `@johnhenry/leserve`'s `serve()` option
   *  of the same name. Pass `"0.0.0.0"` (or `"::"`) to explicitly opt in to
   *  binding every interface instead of loopback-only. */
  hostname?: string;
  https?: {
    key: string;
    cert: string;
  };
};
```

### `stop(server)`

Stops the server started with the given `start()`-resolved value (or, for
backwards compatibility, its bare `index`). Open WebSockets are closed with
code `1001`, and any peer that has not completed the close after one second
is disconnected. In-flight HTTP responses are waited for, so a stream that
never ends (such as an open Server-Sent Events response) keeps `stop()`
pending.

### `use(middleware)`

Registers a middleware, run in registration order before routing/dispatch of
HTTP requests (it does not run for WebSocket upgrades).
Both `use` and `route` (below) take the same `(request, ctx)` shape — `ctx`
is `{ params, state, remoteAddress, raw }` (`state` is a fresh `Map` per
request, for passing data between middlewares/handlers; `params` is `{}`
until a route actually matches):

```javascript
use(async (req, ctx) => {
  console.log(`[Middleware] ${req.method} ${req.url} from ${ctx.remoteAddress}`);
  return req;
});
```

### `route(method, path, handler)`

Registers a route. `path` is compiled with
[`URLPattern`](https://developer.mozilla.org/en-US/docs/Web/API/URLPattern)
(the native global) --
segments prefixed with `:` are captured into `ctx.params`:

```javascript
route("GET", "/hello/:name", async (req, ctx) => {
  return new Response(`Hello, ${ctx.params.name}!`, { status: 200 });
});
```

A route handler or `fetch` listener that produces something other than a
`Response` gets the client a `500` and dispatches an `error` event.

### `emit(name, detail)`

Dispatches a real `CustomEvent(name, { detail })` on the same `EventTarget`
`addEventListener` listens on.

### `createServerSentEvent(data, event?, id?)`

Formats a single `text/event-stream` frame:

```javascript
addEventListener("fetch", (event) => {
  if (!event.request.url.endsWith("/sse")) return;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(createServerSentEvent({ hello: "world" }, "update"));
    },
  });
  event.respondWith(
    new Response(stream, { headers: { "Content-Type": "text/event-stream" } })
  );
});
```

### WebSockets

```javascript
addEventListener("websocket", (event) => {
  event.socket.on("message", (message) => {
    event.socket.send(`Echo: ${message}`);
  });
});
```

## Exports

| Export                    | Description                                                                |
| -------------------------- | --------------------------------------------------------------------------- |
| `@johnhenry/servant` or `@johnhenry/servant/controls` | `start`, `stop`, `use`, `route`, `emit`, `createServerSentEvent`, `addEventListener`, `removeEventListener` |
| `@johnhenry/servant/event` | Side-effecting module; attaches `addEventListener`/`removeEventListener` to `globalThis` |

## Security model

servant is a thin, self-contained HTTP/WebSocket server loop — it does not
add any request-level security controls beyond what raw Node `http`/`https`
gives you, and says so plainly rather than implying otherwise. None of the
"still yours" items below is a defect specific to servant — it is what "a
thin wrapper around Node's `http`/`https`/`ws`" means. If you need any of
these protections, add them yourself in `use()` middleware or in front of
servant (a reverse proxy), the same way you would for Express or any other
minimal Node HTTP framework.

**What servant guarantees:**

- **Dispatch is total, synchronous-in-order, and nothing is dropped or
  duplicated by the framework itself.** `start()` runs every registered
  `use()` middleware in registration order, then routing, for every HTTP
  request that reaches the process — there is no framework-level condition under
  which a request silently disappears or reaches a handler twice.
- **Only errors carrying an explicit, valid 400–599 `.status` are ever
  reflected to the client as `error.message`.** Any other thrown error —
  no `.status`, or an invalid one — becomes the generic
  `"Internal Server Error"`. Nothing in the error path leaks message
  content for errors you didn't explicitly tag as safe to show.
- **WebSocket handshakes expose the full handshake request, including the
  client's `Origin` header, via `event.request`** — `WebSocketEvent`
  carries both `.socket` (the raw `ws` connection) and `.request` (the
  handshake converted to a real `Request` through the same `toWebRequest()`
  HTTP requests use), so an origin check is always possible even
  though servant doesn't perform one for you.
- **`start()` binds loopback only (`"localhost"`) by default, not every
  interface.** A `servant` server is not reachable from the LAN unless you
  explicitly pass `hostname: "0.0.0.0"` (or `"::"`) to `start()`
  ([#6](https://github.com/johnhenry/servant/issues/6)).

**What is still yours:**

- **No authentication or authorization.** `start()`/`use()`/`route()`
  dispatch every HTTP request that reaches the process to your
  middleware/handler chain. Access control, session/cookie validation, and
  API-key checks are entirely your responsibility to add via `use()`.
- **`use()` middleware does not run for WebSocket upgrades.** A handshake goes
  straight to your `"websocket"` listener, on any path, so anything you
  enforce in `use()` has to be checked again there, using `event.request`.
- **`request.url` is built from the client-supplied `Host` header,
  unvalidated.** Both `controls.mjs`'s own routing
  (`new URL(req.url, \`http://${req.headers.host}\`)`) and the shared
  `toWebRequest()` it depends on (`@johnhenry/webwire/to-web-request`)
  construct the request's URL/origin straight from `req.headers.host`,
  falling back to `"localhost"` only if the header is absent entirely —
  there is no allowlist or validation otherwise. A client can send any
  `Host` value it wants. If a handler reads `request.url` (or its
  `.host`/`.origin`) to build absolute links, redirects, password-reset
  URLs, or a CORS decision, that value is attacker-controlled input, not a
  trustworthy one — unless a reverse proxy in front of servant
  strips/overwrites the inbound `Host` header before the request reaches
  it.
- **No built-in CORS, rate limiting, or request body size limit.** All of
  that is left to middleware you write with `use()`; nothing here imposes
  a ceiling on request size or concurrency by default.
- **WebSocket connections are accepted with no `Origin` check by
  default.** `wss.on("connection", ...)` dispatches every incoming
  handshake to your `"websocket"` listener regardless of the connecting
  page's origin — the Same-Origin Policy does not apply to WebSocket
  handshakes, so any web page can open a connection the same way a
  legitimate client would (cross-site WebSocket hijacking) unless you check
  for it yourself using the `event.request`/`event.socket.close()` access
  described above; servant itself enforces nothing by default.
- **Passing `hostname: "0.0.0.0"` (or `"::"`) is an explicit, deliberate
  opt-in to exposing the server to every network interface** (including
  the LAN, and any other network the host is on) — once you've opted in,
  every other item in this list (no auth, no CORS/rate limiting, unvalidated
  `Host`) applies to a much larger set of potential clients than
  loopback-only, and is still entirely your responsibility to mitigate.

## Family

servant isn't a standalone server from scratch — it's a real, load-bearing
consumer of one sibling package's request-conversion utility, and otherwise
deliberately shares nothing with the rest of the family.

- **[`@johnhenry/webwire`](https://github.com/johnhenry/webwire)** —
  `webwire/to-web-request`'s `toWebRequest()` (the Node `IncomingMessage` →
  Web `Request` conversion) is a real, non-optional `dependency` here, not
  a `file:` path or a peer dependency: servant genuinely can't function
  without it. This is the *only* sibling code servant uses at runtime —
  servant owns its own `http`/`https` server loop, its own
  `WebSocketServer` wiring, and its own middleware/route arrays, and
  doesn't interoperate with `leserve`'s (or any other family member's)
  `serve()`. servant was itself extracted from
  [`@johnhenry/leserve`](https://github.com/johnhenry/leserve)'s
  `controls.mjs`/`event.mjs` — see [`CHANGELOG.md`](./CHANGELOG.md)'s
  `0.0.0` entry for the history.

## License

This project is licensed under the MIT License.
