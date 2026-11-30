import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createClient } from "../vibe_starter/mstash.js";

const client = readFileSync(new URL("../vibe_starter/mstash.js", import.meta.url), "utf8");
const wrapper = readFileSync(new URL("../vibe_starter/mstash-embed.js", import.meta.url), "utf8");
const exports = "\nexport { MStashError, createClient };\n";

function loadEmbed(dataset, fetch, { src = "https://cdn.example/mstash-embed.js", sessionStorage, location } = {}) {
  if (!client.endsWith(exports)) throw new Error("Client export marker is missing");
  const window = { sessionStorage };
  const console = { error: vi.fn() };
  runInNewContext(`(function () {\n${client.slice(0, -exports.length)}\n${wrapper}\n})();`, {
    window,
    document: { currentScript: { src, dataset } },
    fetch,
    console,
    location,
    URL,
    URLSearchParams,
  });
  return Object.assign(window, { console });
}

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

describe("standalone browser client", () => {
  it("authenticates and uses the existing resource API without cookies", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ token: "user-token" }) })
      .mockResolvedValue({ ok: true, text: async () => JSON.stringify({ data: { slug: "main" } }) });
    const { mStash, MStashClient } = loadEmbed({ apiUrl: "https://api.example/", appKey: "pk_app" }, fetch);
    await mStash.signup({ email: "a@example.com", password: "long-password", username: "user" });
    expect(mStash.token).toBe("user-token");
    const record = { slug: "main", title: "Profile", visibility: "private", data: {} };
    await mStash.savePersonal("profile", record);
    await mStash.updatePersonal("profile", "main", record);
    expect((await mStash.getPersonal("profile", "main")).data.slug).toBe("main");
    await mStash.getShared("config", "main");
    await mStash.getPublicShared("config", "main");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.example/v1/auth/signup",
      "https://api.example/v1/me/resources/profile",
      "https://api.example/v1/me/resources/profile/main",
      "https://api.example/v1/me/resources/profile/main",
      "https://api.example/v1/shared/resources/config/main",
      "https://api.example/v1/public/shared/resources/config/main",
    ]);
    expect(fetch.mock.calls[1][1]).toMatchObject({
      method: "POST",
      credentials: "omit",
      headers: { "X-M-Stash-App": "pk_app", Authorization: "Bearer user-token" },
      body: JSON.stringify(record),
    });
    expect(fetch.mock.calls[2][1].method).toBe("PUT");
    const other = new MStashClient({ apiUrl: "https://other.example", appKey: "pk_other" });
    expect(other.token).toBeNull();
    mStash.logout();
    expect(mStash.token).toBeNull();
  });

  it("defaults to the script origin, rejects secret keys, and surfaces API errors", async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: false, status: 409, text: async () => JSON.stringify({ error: "already exists", code: "email_taken" }),
    });
    const { mStash, MStashClient } = loadEmbed({ appKey: "pk_app" }, fetch);
    await expect(mStash.login({ email: "a@example.com", password: "password" }))
      .rejects.toMatchObject({ message: "already exists", status: 409, body: { code: "email_taken" } });
    expect(fetch.mock.calls[0][0]).toBe("https://cdn.example/v1/auth/login");
    expect(() => new MStashClient({ appKey: "sk_secret" })).toThrow("publishable");
    expect(() => new MStashClient({ appKey: "pk_app", token: "sk_secret" })).toThrow("Secret");
  });

  it("logs a fix-it hint instead of crashing the page when the key is missing", () => {
    const fetch = vi.fn();
    const loaded = loadEmbed({}, fetch);
    expect(loaded.mStash).toBeNull();
    expect(typeof loaded.MStashClient).toBe("function");
    expect(loaded.console.error).toHaveBeenCalledWith(expect.stringContaining('data-app-key="pk_…"'));
  });

  it("reads the key from ?app=, exposes the full client, and persists the token when asked", async () => {
    const storage = memoryStorage();
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ token: "user-token" }) })
      .mockResolvedValue({ ok: true, text: async () => JSON.stringify({ data: [], page: { limit: 20, nextCursor: null } }) });
    const options = { src: "https://cdn.example/mstash-embed.js?app=pk_query", sessionStorage: storage };
    const first = loadEmbed({ persist: "session" }, fetch, options);
    await first.mStash.login({ email: "a@example.com", password: "long-password" });
    await first.mStash.me.list("notes");
    expect(fetch.mock.calls[1][1].headers).toMatchObject({ "X-M-Stash-App": "pk_query", Authorization: "Bearer user-token" });

    const reloaded = loadEmbed({ persist: "session" }, fetch, options);
    expect(reloaded.mStash.token).toBe("user-token");
    reloaded.mStash.logout();
    expect(loadEmbed({ persist: "session" }, fetch, options).mStash.token).toBeNull();
  });

  it("turns an opaque network or CORS failure into an actionable MStashError", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const { mStash } = loadEmbed({ appKey: "pk_app" }, fetch, { location: { origin: "http://localhost:5173" } });
    await expect(mStash.public.list("notes")).rejects.toMatchObject({
      name: "MStashError",
      status: 0,
      body: { code: "network_error" },
      message: expect.stringContaining("http://localhost:5173"),
    });
  });

  it("notifies subscribe() listeners only when the token changes and unsubscribes cleanly", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ token: "tok-1" }) })
      .mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ token: "tok-2" }) });
    const { mStash } = loadEmbed({ appKey: "pk_app" }, fetch);
    const seen = [];
    const unsubscribe = mStash.subscribe((next) => seen.push(next));

    await mStash.signup({ email: "a@example.com", password: "long-password", username: "user" });
    mStash.setToken("tok-1"); // no-op: same token
    await mStash.login({ email: "a@example.com", password: "long-password" });
    mStash.logout();
    mStash.logout(); // no-op: already signed out
    unsubscribe();
    mStash.setToken("tok-3");

    expect(seen).toEqual(["tok-1", "tok-2", null]);
  });

  it("supports persist and subscribe on createClient directly and stays SSR-safe without storage", async () => {
    const originalWindow = globalThis.window;
    const storage = memoryStorage();
    const fetch = vi.fn().mockResolvedValue({ ok: true, text: async () => JSON.stringify({ token: "tok-ssr" }) });

    // SSR: no window / storage present.
    globalThis.window = undefined;
    try {
      const ssrClient = createClient({ api: "https://api.example", app: "pk_app", persist: "session", fetch });
      expect(ssrClient.token).toBeNull();
      await ssrClient.login({ email: "a@example.com", password: "long-password" });
      expect(ssrClient.token).toBe("tok-ssr");
    } finally {
      globalThis.window = originalWindow;
    }

    // Browser storage via createClient directly, never persisting sk_ secret keys.
    globalThis.window = { localStorage: storage };
    try {
      const first = createClient({ api: "https://api.example", app: "pk_app", persist: "local", fetch });
      first.setToken("sk_server_only");
      expect(storage.getItem("m-stash:token:pk_app")).toBeNull();
      first.setToken("tok-persisted");
      expect(storage.getItem("m-stash:token:pk_app")).toBe("tok-persisted");

      const second = createClient({ api: "https://api.example", app: "pk_app", persist: "local", fetch });
      expect(second.token).toBe("tok-persisted");
    } finally {
      globalThis.window = originalWindow;
    }
  });
});
