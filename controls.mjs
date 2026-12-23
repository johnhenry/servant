import http from "node:http";
import https from "node:https";
import { WebSocketServer } from "ws";
import { Readable, pipeline } from "node:stream";
import { toWebRequest } from "@johnhenry/webwire/to-web-request";
import { URLPatternImpl } from "./urlpattern.mjs";

// A real EventTarget, not an EventEmitter wearing addEventListener/
// removeEventListener as aliases for .on()/.off(). Every event dispatched
// through it is a genuine Event (or a real, standard subclass like
// ErrorEvent) -- see the WinterTC Minimum Common Web API
// (https://min-common-api.proposal.wintertc.org/), which requires
// EventTarget/Event/CustomEvent/ErrorEvent as globals every conformant
// server-side runtime exposes. All four are real, native globals on this
// package's engines floor (Node 26+) -- confirmed directly; ErrorEvent in
// particular is a genuinely recent addition (still missing on Node 24),
// which is why the floor is 26, not just "some Node".
//
// This is a real, intentional breaking change from the previous
// EventEmitter-based dispatch: a handler registered for "error" used to
// receive the raw thrown Error directly; it now receives an ErrorEvent
// (with the same `.message`, plus `.error` holding the original Error).
// "start"/"stop"/"websocket" similarly now receive a real Event carrying
// the same property names previously destructured directly off a plain
// object (`.index`/`.port`/`.socket`), not the bare value itself.
// "fetch" is unchanged in shape -- it was already `.request`/
// `.respondWith()` on the object handed to the listener; that object is
// now a genuine FetchEvent instance instead of a plain object, but nothing
// a handler reads or calls needs to change.
const target = new EventTarget();

class FetchEvent extends Event {
  #response;
  #error;
  // Real service workers let a listener do async work before calling
  // respondWith() (and/or hand respondWith() a Promise<Response> directly)
  // -- the dispatcher is expected to wait for that before falling through
  // to a default response. EventTarget#dispatchEvent() itself has no such
  // waiting built in: it invokes every listener synchronously and returns
  // immediately, ignoring whatever a listener returns. So an async fetch
  // listener's returned promise is stashed here (by the addEventListener
  // wrapper below) and awaited by settle(), which start()'s dispatch site
  // calls after dispatchEvent() returns, before reading `.response`/`.error`.
  #pending = [];
  constructor(request) {
    super("fetch");
    this.request = request;
  }
  respondWith(response) {
    this.#response = response;
  }
  /** @private -- set by the addEventListener("fetch", ...) wrapper below, read by start()'s dispatch site. */
  reportError(error) {
    this.#error = error;
  }
  /** @private -- called by the addEventListener("fetch", ...) wrapper below for every listener invocation that returns a thenable, so settle() knows to wait for it. */
  waitFor(promise) {
    this.#pending.push(promise);
  }
  /**
   * @private -- awaited by start()'s dispatch site, after dispatchEvent()
   * returns, before reading `.response`/`.error`. Waits for every async
   * listener to finish (so a respondWith() called after an `await` is seen),
   * then resolves `.response` itself in case it was set to a Promise<Response>
   * rather than a Response.
   */
  async settle() {
    if (this.#pending.length) {
      await Promise.allSettled(this.#pending);
    }
    if (this.#response && typeof this.#response.then === "function") {
      this.#response = await this.#response;
    }
  }
  get response() {
    return this.#response;
  }
  get error() {
    return this.#error;
  }
}

class StartEvent extends Event {
  constructor(index, port, hostname) {
    super("start");
    this.index = index;
    this.port = port;
    // The actual bound address (from `server.address()`, not just an echo
    // of the requested `options.hostname`) -- see https://github.com/johnhenry/servant/issues/6.
    // `hostname` is the name leserve's equivalent `serve()` option uses
    // (default `"localhost"`); matched here for family-wide consistency.
    this.hostname = hostname;
  }
}

class StopEvent extends Event {
  constructor(index) {
    super("stop");
    this.index = index;
  }
}

class WebSocketEvent extends Event {
  constructor(socket, request) {
    super("websocket");
    this.socket = socket;
    /** The original handshake Request -- read `.headers.get("origin")` to reject cross-site connections servant itself does not filter. */
    this.request = request;
  }
}

// "fetch" is the one event whose whole point is producing a return value
// (the response) that start()'s request handler is synchronously depending
// on -- every other event here (start/stop/websocket/error/custom) is a
// genuine fire-and-forget notification. But real EventTarget#dispatchEvent
// does *not* propagate a synchronously-thrown listener exception to its
// caller the way EventEmitter#emit does -- it reports it on the next tick
// instead (confirmed directly: a throwing listener crashes the process one
// tick later, dispatchEvent() itself returns normally). Without a wrapper,
// a throwing fetch handler would crash the whole server instead of
// producing a clean 500 the way it always has, and a throwing websocket
// handler would take the server down with it. "fetch" and "websocket"
// listeners (functions and `{ handleEvent }` objects alike) are wrapped --
// addEventListener/removeEventListener are the real, unmodified
// EventTarget methods for every other event name.
const reportError = (error) => {
  target.dispatchEvent(new ErrorEvent("error", { error, message: error?.message }));
};

const onListenerError = {
  fetch: (fetchEvent, error) => {
    fetchEvent.reportError(error);
  },
  websocket: (event, error) => {
    reportError(error);
    event.socket?.close(1011, "Internal Server Error");
  },
};

const listenerWrappers = {
  fetch: new WeakMap(),
  websocket: new WeakMap(),
};

const isListener = (handler) =>
  typeof handler === "function" ||
  (typeof handler === "object" && handler !== null);

const wrapListener = (type, handler) => {
  const wrappers = listenerWrappers[type];
  if (!wrappers.has(handler)) {
    wrappers.set(handler, function (event) {
      try {
        const result =
          typeof handler === "function"
            ? handler.call(this, event)
            : handler.handleEvent(event);
        // An async listener's body up to its first `await` still runs
        // synchronously here (so a synchronous throw before any `await`
        // is still caught below), but everything after that first
        // `await` -- including a respondWith() call -- only happens once
        // this returned promise settles. For "fetch", register it so
        // settle() (called from start()'s dispatch site, after
        // dispatchEvent() returns) waits for it before checking whether
        // respondWith() was called.
        if (result && typeof result.then === "function") {
          const handled = result.then(undefined, (error) => {
            onListenerError[type](event, error);
          });
          if (type === "fetch") event.waitFor(handled);
        }
      } catch (error) {
        onListenerError[type](event, error);
      }
    });
  }
  return wrappers.get(handler);
};

const addEventListener = (event, handler, options) => {
  if (Object.hasOwn(listenerWrappers, event) && isListener(handler)) {
    target.addEventListener(event, wrapListener(event, handler), options);
    return;
  }
  target.addEventListener(event, handler, options);
};

const removeEventListener = (event, handler, options) => {
  if (Object.hasOwn(listenerWrappers, event) && listenerWrappers[event].has(handler)) {
    target.removeEventListener(event, listenerWrappers[event].get(handler), options);
    return;
  }
  target.removeEventListener(event, handler, options);
};

// Node's EventTarget does *not* special-case "error" the way EventEmitter
// does (emitting to zero listeners there just throws) -- dispatchEvent()
// with no listeners registered is always a silent no-op, for every event
// name including "error". That's the correct behavior here (an
// unregistered error listener is optional, not a requirement -- see the
// "no crash with zero error listeners" test), so no permanent no-op
// listener is needed the way the old EventEmitter-based version required
// one.

const middlewares = [];
/** @type {{ method: string, pattern: InstanceType<typeof URLPatternImpl>, handler: Function }[]} */
const routes = [];

const servers = [];
/** @type {WeakMap<http.Server, WebSocketServer>} */
const webSocketServers = new WeakMap();
// How long stop() waits for WebSocket peers to answer the closing handshake
// before dropping their connections.
const WEBSOCKET_CLOSE_TIMEOUT = 1000;

// The write phase reads `.status`, `.headers` and `.body`. Checked by shape
// rather than `instanceof` so a Response from another implementation (for
// example the `undici` package's own) keeps working.
const assertResponse = (response) => {
  if (
    !Number.isInteger(response?.status) ||
    typeof response.headers?.[Symbol.iterator] !== "function"
  ) {
    throw new TypeError("Handler did not produce a Response");
  }
};

const start = async (options) => {
  const handler = async (req, res) => {
    let response;

    try {
      // Converting the raw request can itself throw (e.g. a malformed
      // request-target that Node's HTTP parser lets through but isn't a
      // valid URL). This must happen *inside* the try block — previously
      // it ran before it, so a single malformed request threw an uncaught
      // exception that crashed the whole process.
      const request = toWebRequest(req, { attachRaw: true });
      const ctx = {
        params: {},
        state: new Map(),
        remoteAddress: req.socket?.remoteAddress,
        raw: req,
      };

      for (const middleware of middlewares) {
        const result = await middleware(request, ctx);
        if (result instanceof Response) {
          response = result;
          break;
        }
      }

      if (!response) {
        const url = new URL(req.url, `http://${req.headers.host}`);
        let matchedRoute;
        let match;
        for (const candidate of routes) {
          if (candidate.method !== req.method) continue;
          match = candidate.pattern.exec(url);
          if (match) {
            matchedRoute = candidate;
            break;
          }
        }

        if (matchedRoute) {
          ctx.params = { ...match.pathname.groups };
          response = await matchedRoute.handler(request, ctx);
        } else {
          const fetchEvent = new FetchEvent(request);
          target.dispatchEvent(fetchEvent);
          // dispatchEvent() itself only runs listeners synchronously and
          // returns immediately -- it does not wait for an async listener's
          // returned promise. settle() (see FetchEvent above) waits for any
          // such promise before we check `.response`/`.error` below, so a
          // listener that awaits before calling respondWith() (or hands
          // respondWith() a Promise<Response>) is honored instead of losing
          // the race to the 404 fallback further down.
          await fetchEvent.settle();
          // Re-throw synchronously here (inside this function's own
          // try/catch, below) rather than at the point the listener itself
          // threw -- see the wrapper in addEventListener() above for why.
          if (fetchEvent.error) throw fetchEvent.error;
          response = fetchEvent.response;
          if (!response) {
            response = new Response("Not Found", { status: 404 });
          }
        }
      }

      if (!response) {
        response = new Response("Not Found", { status: 404 });
      }
      assertResponse(response);
    } catch (error) {
      reportError(error);
      // Prefer a tagged status from the error (e.g. the 400 thrown by
      // `toWebRequest()` for a malformed URL, or a 413 a handler throws
      // for an oversized payload) so those don't get flattened into a
      // generic 500.
      const status =
        Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
          ? error.status
          : 500;
      response = new Response(
        status === 500 ? "Internal Server Error" : error.message || "Error",
        { status }
      );
    }

    // Writing can fail too (e.g. a `Response.error()`, or a body that was
    // already read), and nothing above this function would catch it.
    try {
      send(res, response);
    } catch (error) {
      reportError(error);
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(500);
        res.end("Internal Server Error");
      }
    }
  };

  const send = (res, response) => {
    // `Headers` iteration yields one [name, value] pair per occurrence for
    // headers that aren't combined (notably `Set-Cookie`, which the Fetch
    // spec deliberately keeps distinct instead of comma-joining). Passing
    // that straight through `Object.fromEntries()` collapses duplicate
    // keys, silently dropping all but the last Set-Cookie header. Collect
    // same-named values first and hand Node an array so it emits one
    // header line per value.
    const headersByName = new Map();
    for (const [key, value] of response.headers) {
      if (headersByName.has(key)) {
        headersByName.get(key).push(value);
      } else {
        headersByName.set(key, [value]);
      }
    }
    const headObject = {};
    for (const [key, values] of headersByName) {
      headObject[key] = values.length === 1 ? values[0] : values;
    }
    // Taken before writeHead(): this throws for a body that is locked or
    // already read, while a 500 can still be sent instead.
    const stream =
      response.body instanceof ReadableStream
        ? Readable.fromWeb(response.body)
        : null;
    res.writeHead(response.status, headObject);

    if (stream) {
      // `.pipe()` does not forward source errors to the destination — if
      // the stream errors mid-response, the unhandled 'error' event on the
      // Readable crashes the whole process. `pipeline()` wires up error
      // propagation and destroys both sides for us.
      pipeline(stream, res, (err) => {
        if (err) {
          reportError(err);
          res.destroy(err);
        }
      });
    } else {
      res.end(response.body);
    }
  };

  const server = options.https
    ? https.createServer(options.https, handler)
    : http.createServer(handler);

  const wss = new WebSocketServer({ server });

  wss.on("connection", (ws, req) => {
    // `ws` emits "error" for protocol violations (an invalid frame, say);
    // with no listener that is an uncaught exception.
    ws.on("error", reportError);
    // Same conversion the main request handler uses -- gives listeners a
    // real Request (`.headers.get("origin")`, `.url`, etc.) instead of the
    // raw Node IncomingMessage, consistent with every other event here.
    let request;
    try {
      request = toWebRequest(req, { attachRaw: true });
    } catch (error) {
      reportError(error);
      ws.close(1008, "Bad Request");
      return;
    }
    target.dispatchEvent(new WebSocketEvent(ws, request));
  });

  // Default to loopback-only, not every interface. Node's own default --
  // what you get by never passing a second argument to `server.listen()`,
  // which is what this used to do -- is "all interfaces" (`0.0.0.0`/`::`),
  // silently exposing a dev server to the whole LAN. Matches leserve's
  // `serve()`, which takes the same option name (`hostname`) with the same
  // `"localhost"` default; `"0.0.0.0"` (or `"::"`) is still available as an
  // explicit opt-in. See https://github.com/johnhenry/servant/issues/6.
  const hostname = options.hostname ?? "localhost";

  return new Promise((resolve, reject) => {
    // `ws` re-emits the HTTP server's "error" on the WebSocketServer, where
    // having no listener is an uncaught exception. Before the server is
    // listening, an error (EADDRINUSE, EACCES, ...) rejects start(); after
    // that it is reported as an "error" event.
    let listening = false;
    wss.on("error", (error) => {
      if (listening) reportError(error);
      else reject(error);
    });
    server.listen(options.port, hostname, () => {
      listening = true;
      const index = servers.length;
      servers.push(server);
      webSocketServers.set(server, wss);
      // Read back what was actually bound (e.g. `"localhost"` resolves to
      // `127.0.0.1` or `::1`) rather than just echoing the requested
      // `hostname` -- same reasoning as `actualPort` below: a caller that
      // wants to print/log the real address needs the real one.
      const address = server.address();
      const actualPort = address?.port ?? options.port;
      const actualHostname = address?.address ?? hostname;
      target.dispatchEvent(new StartEvent(index, actualPort, actualHostname));
      resolve({
        index,
        port: actualPort,
        hostname: actualHostname,
        // An IPv6 address has to be bracketed inside a URL.
        url: `http${options.https ? "s" : ""}://${
          actualHostname.includes(":") ? `[${actualHostname}]` : actualHostname
        }:${actualPort}/`,
      });
    });
  });
};

const stop = (indexOrServer) => {
  // `start()` used to resolve to a bare index; it now resolves to
  // `{ index, port, hostname, url }` so callers can see the actual bound
  // address (https://github.com/johnhenry/servant/issues/6). Accept both
  // shapes here so existing `stop(index)` callers (and this package's own
  // tests) keep working unchanged.
  const index =
    typeof indexOrServer === "object" && indexOrServer !== null
      ? indexOrServer.index
      : indexOrServer;
  const server = servers[index];
  return new Promise((resolve) => {
    if (server?.listening) {
      // server.close() waits for every connection to end, and an open
      // WebSocket never does on its own.
      const sockets = webSocketServers.get(server)?.clients ?? [];
      for (const socket of sockets) socket.close(1001, "Server stopping");
      const timer = setTimeout(() => {
        for (const socket of sockets) socket.terminate();
      }, WEBSOCKET_CLOSE_TIMEOUT);
      server.close(() => {
        clearTimeout(timer);
        target.dispatchEvent(new StopEvent(index));
        delete servers[index];
        resolve();
      });
    } else {
      resolve();
    }
  });
};

// Generic escape hatch for consumer-defined event names, e.g.
// `emit("customEvent", payload)`. `CustomEvent`'s own `.detail` is the
// standard place for an arbitrary payload on a generic event -- unlike
// "fetch"/"start"/"stop"/"websocket"/"error" above, there's no fixed shape
// to flatten onto named properties here, since the payload can be
// anything.
const emit = (event, detail) => {
  return target.dispatchEvent(new CustomEvent(event, { detail }));
};

const use = (middleware) => {
  middlewares.push(middleware);
};

const route = (method, path, handler) => {
  // URLPattern's `:name` colon-parameter syntax is a superset of what this
  // package's own hand-rolled matcher already supported, so every existing
  // `route(method, "/hello/:name", ...)` call keeps working unchanged --
  // only the *matching engine* underneath changed, along with what a
  // handler receives the params through (see below).
  const pattern = new URLPatternImpl({ pathname: path });
  routes.push({ method, pattern, handler });
};

const createServerSentEvent = (data, event, id) => {
  let sseData = "";
  if (event) {
    sseData += `event: ${event}\n`;
  }
  if (id) {
    sseData += `id: ${id}\n`;
  }
  sseData += `data: ${JSON.stringify(data)}\n\n`;
  return sseData;
};

export {
  servers,
  addEventListener,
  removeEventListener,
  start,
  stop,
  emit,
  use,
  route,
  createServerSentEvent,
};
