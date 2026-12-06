// @ts-self-types="./mstash.d.ts"
// mstash.js — a zero-dependency m-stash client for browsers and Node 18+.
//
//   import { createClient } from "./mstash.js";
//   const stash = createClient({ api: "https://…", app: "pk_…" });
//   await stash.signup({ email, password, username }); // keeps the token
//   await stash.me.create("notes", { slug: "first", title: "First", visibility: "private", data: { body: "hi" } });
//   const { data } = await stash.me.list("notes");
//
// Server-side shared writes: createClient({ api, app, token: process.env.M_STASH_SECRET_KEY }).
// Never ship a secret key (sk_…) to a browser; the publishable key (pk_…) is safe there.
// Plain HTML, no build step: <script src="https://…/mstash-embed.js" data-app-key="pk_…"></script>
// exposes this same client as window.mStash.
// TypeScript: keep mstash.d.ts next to this file and the types are picked up automatically.

class MStashError extends Error {
  constructor(status, body) {
    super((body && body.error) || `m-stash request failed with HTTP ${status}`);
    this.name = "MStashError";
    this.status = status;
    this.body = body;
  }
}

function tokenStore(persist) {
  try {
    const win = globalThis.window;
    if (persist === "session") return (win && win.sessionStorage) || globalThis.sessionStorage || null;
    if (persist === "local") return (win && win.localStorage) || globalThis.localStorage || null;
  } catch {
    // Storage access throws in some privacy modes, sandboxed iframes, and SSR.
  }
  return null;
}

// parseServerSentEvent turns one raw SSE frame into { event, ...payload }, or
// null for heartbeats/comments and non-JSON data. Follows the SSE line grammar:
// `field: value`, blank lines separate events, lines starting with `:` are
// comments.
function parseServerSentEvent(frame) {
  let eventName = "message";
  let data = "";
  for (const line of frame.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") eventName = value;
    else if (field === "data") data += (data ? "\n" : "") + value;
  }
  if (!data) return null;
  try {
    const payload = JSON.parse(data);
    return payload && typeof payload === "object" ? { event: eventName, ...payload } : { event: eventName, data: payload };
  } catch {
    return null;
  }
}

function createClient({ api, app, token = null, persist = null, fetch: fetchImpl = globalThis.fetch } = {}) {
  if (!api || !app) throw new Error("createClient needs { api, app }");
  const base = String(api).replace(/\/+$/, "");
  const store = tokenStore(persist);
  const storageKey = `m-stash:token:${app}`;
  let saved = null;
  if (!token && store) {
    try {
      saved = store.getItem(storageKey);
    } catch {
      saved = null;
    }
  }
  let bearer = token || saved || null;
  const listeners = new Set();

  function remember() {
    if (!store) return;
    try {
      // Never write a server secret key (sk_...) into browser storage.
      if (bearer && !String(bearer).startsWith("sk_")) store.setItem(storageKey, bearer);
      else store.removeItem(storageKey);
    } catch {
      // Persistence is best-effort.
    }
  }

  function setBearer(next) {
    const normalized = next || null;
    const changed = normalized !== bearer;
    bearer = normalized;
    remember();
    if (changed) {
      for (const listener of [...listeners]) {
        listener(bearer);
      }
    }
  }

  async function call(method, path, body, query) {
    const headers = { "X-M-Stash-App": app };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    const search = query ? new URLSearchParams(Object.entries(query).filter(([, value]) => value != null)).toString() : "";
    let response;
    try {
      response = await fetchImpl(base + path + (search ? `?${search}` : ""), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
      });
    } catch (cause) {
      // Browsers report CORS rejections and unreachable hosts as an opaque TypeError.
      const page = globalThis.location?.origin;
      const error = new MStashError(0, {
        error:
          `Could not reach m-stash at ${base}.` +
          (page ? ` If ${page} is not in the app's Allowed browser origins, add it in the console.` : ""),
        code: "network_error",
      });
      error.cause = cause;
      throw error;
    }
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = { error: text };
    }
    if (!response.ok) throw new MStashError(response.status, payload);
    return payload;
  }

  // watch opens a Server-Sent Events stream of changes for a scope. It uses
  // fetch (not EventSource) so the bearer token rides in the Authorization
  // header instead of the URL. handlers: { onEvent, onOpen, onError } or a bare
  // onEvent function. Returns a handle with .close(); the stream also closes when
  // an optional AbortSignal fires. Each event is { kind, id, type, slug,
  // visibility, occurredAt } where kind is created | updated | removed.
  function watch(path, handlers = {}) {
    const { onEvent, onOpen, onError, signal } = typeof handlers === "function" ? { onEvent: handlers } : handlers;
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    (async () => {
      try {
        const headers = { "X-M-Stash-App": app, Accept: "text/event-stream" };
        if (bearer) headers.Authorization = `Bearer ${bearer}`;
        const response = await fetchImpl(base + path, { method: "GET", headers, credentials: "omit", signal: controller.signal });
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          let body = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            body = { error: text };
          }
          throw new MStashError(response.status, body);
        }
        if (!response.body || typeof response.body.getReader !== "function") {
          throw new MStashError(0, { error: "This runtime cannot stream responses; poll with list() instead.", code: "streaming_unsupported" });
        }
        onOpen?.();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const frame = parseServerSentEvent(buffer.slice(0, boundary));
            buffer = buffer.slice(boundary + 2);
            if (frame) onEvent?.(frame);
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return; // close() is a clean stop, not an error.
        onError?.(error);
      }
    })();
    return { close: () => controller.abort() };
  }

  const seg = encodeURIComponent;
  // dataPath normalizes a field reference to the data.* namespace so callers can
  // write "score" or "data.score" interchangeably; only data.* is writable.
  const dataPath = (field) => (String(field).startsWith("data.") ? String(field) : `data.${field}`);

  // liveResources is a resource client with a .watch(handlers) that streams
  // changes for that scope over SSE.
  function liveResources(prefix, streamPath) {
    const api = resources(prefix);
    api.watch = (handlers) => watch(streamPath, handlers);
    return api;
  }

  const sharedResources = liveResources("/v1/shared/resources", "/v1/shared/stream");
  // react / unreact are idempotent per-user toggles on a shared record. Both
  // resolve to { data: { kind, count, reacted } }.
  sharedResources.react = (type, slug, kind) =>
    call("POST", `/v1/shared/resources/${seg(type)}/${seg(slug)}/reactions/${seg(kind)}`);
  sharedResources.unreact = (type, slug, kind) =>
    call("DELETE", `/v1/shared/resources/${seg(type)}/${seg(slug)}/reactions/${seg(kind)}`);

  // listQuery turns the ergonomic list options into the server's query string.
  // filter is JSON-encoded, include/select accept arrays or CSV, and absent keys
  // are dropped by call() so a bare list() is byte-identical to the old client.
  function listQuery({ limit, cursor, filter, q, sort, count, include, select, semantic } = {}) {
    const query = { limit, cursor, q, sort, semantic };
    if (filter != null) query.filter = typeof filter === "string" ? filter : JSON.stringify(filter);
    if (count) query.count = "1";
    if (include != null) query.include = Array.isArray(include) ? include.join(",") : include;
    if (select != null) query.select = Array.isArray(select) ? select.join(",") : select;
    return query;
  }

  function resources(prefix) {
    const patch = (type, slug, body) => call("PATCH", `${prefix}/${seg(type)}/${seg(slug)}`, body);
    return {
      // list returns { data: [...], page: { limit, nextCursor } }. Options:
      // { limit, cursor, filter, q, sort, count, include, select, semantic }.
      list: (type, options = {}) => call("GET", `${prefix}/${seg(type)}`, undefined, listQuery(options)),
      get: (type, slug) => call("GET", `${prefix}/${seg(type)}/${seg(slug)}`),
      // record: { slug, title, visibility: "private" | "public" | "authenticated" (shared only), data, summary?, content? }
      create: (type, record) => call("POST", `${prefix}/${seg(type)}`, record),
      update: (type, slug, record) => call("PUT", `${prefix}/${seg(type)}/${seg(slug)}`, record),
      // save is update-or-create at the given slug, atomically (PUT ?upsert=1).
      save: (type, slug, record) => call("PUT", `${prefix}/${seg(type)}/${seg(slug)}`, record, { upsert: "1" }),
      // increment is atomic: never read-modify-write a counter.
      increment: (type, slug, field, by = 1) => patch(type, slug, { op: "increment", field: dataPath(field), by }),
      // merge sets the given data.* fields; keys may omit the data. prefix.
      merge: (type, slug, fields) => {
        const set = {};
        for (const [key, value] of Object.entries(fields || {})) set[dataPath(key)] = value;
        return patch(type, slug, { op: "merge", set });
      },
      // unset removes the given data.* fields.
      unset: (type, slug, fields) =>
        patch(type, slug, { op: "unset", unset: (Array.isArray(fields) ? fields : [fields]).map(dataPath) }),
      // toggle flips a boolean data.* field (missing/non-boolean coerces first).
      toggle: (type, slug, field) => patch(type, slug, { op: "toggle", field: dataPath(field) }),
      // addToSet / pull add or remove a scalar in a data.* array (set semantics).
      addToSet: (type, slug, field, value) => patch(type, slug, { op: "addToSet", field: dataPath(field), value }),
      pull: (type, slug, field, value) => patch(type, slug, { op: "pull", field: dataPath(field), value }),
      // push appends a scalar and caps the array to the newest `max` entries.
      push: (type, slug, field, value, max = 100) => patch(type, slug, { op: "push", field: dataPath(field), value, max }),
      remove: (type, slug) => call("DELETE", `${prefix}/${seg(type)}/${seg(slug)}`),
    };
  }

  return {
    get token() {
      return bearer;
    },
    setToken(next) {
      setBearer(next);
    },
    subscribe(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("subscribe expects a function");
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async signup({ email, password, username }) {
      const result = await call("POST", "/v1/auth/signup", { email, password, username });
      setBearer(result.token);
      return result;
    },
    async login({ email, password }) {
      const result = await call("POST", "/v1/auth/login", { email, password });
      setBearer(result.token);
      return result;
    },
    logout() {
      setBearer(null);
    },
    // Email verification and password reset (when the deployment configures
    // email). Requests always answer generically, never revealing whether an
    // account exists; with no email, requestEmailVerification resends to the
    // signed-in user. redirectUrl must be one of the app's allowed origins; the
    // emailed link adds ?token=, which that page passes to the confirm call.
    requestEmailVerification({ email, redirectUrl } = {}) {
      const body = {};
      if (email !== undefined) body.email = email;
      if (redirectUrl !== undefined) body.redirectUrl = redirectUrl;
      return call("POST", "/v1/auth/verify-email/request", body);
    },
    confirmEmailVerification({ token }) {
      return call("POST", "/v1/auth/verify-email/confirm", { token });
    },
    requestPasswordReset({ email, redirectUrl }) {
      const body = { email };
      if (redirectUrl !== undefined) body.redirectUrl = redirectUrl;
      return call("POST", "/v1/auth/password-reset/request", body);
    },
    confirmPasswordReset({ token, password }) {
      return call("POST", "/v1/auth/password-reset/confirm", { token, password });
    },
    // The signed-in user's own records (private unless saved as public).
    // me.watch(handlers) streams live changes to your own space over SSE.
    me: liveResources("/v1/me/resources", "/v1/me/stream"),
    // App-wide records: any signed-in user reads; the owner (admin) or a secret key writes.
    // shared.watch(handlers) streams live changes you are allowed to see;
    // shared.react / shared.unreact toggle an idempotent per-user reaction.
    shared: sharedResources,
    // Public reads, no login. list accepts the same read options as me/shared
    // except semantic (public search is text only): { limit, cursor, filter, q,
    // sort, count, include, select }.
    public: {
      list: (type, options = {}) => call("GET", `/v1/public/shared/resources/${seg(type)}`, undefined, listQuery(options)),
      get: (type, slug) => call("GET", `/v1/public/shared/resources/${seg(type)}/${seg(slug)}`),
      user: (username, type, slug) =>
        call("GET", `/v1/public/${seg(username)}/${seg(type)}${slug ? `/${seg(slug)}` : ""}`),
      // feed returns the cross-user feed of public records of one type, each
      // stamped with its author: { data: [...], page: { limit, nextCursor } }.
      feed: (type, { limit, cursor } = {}) => call("GET", `/v1/public/feed/${seg(type)}`, undefined, { limit, cursor }),
    },
  };
}

export { MStashError, createClient };
