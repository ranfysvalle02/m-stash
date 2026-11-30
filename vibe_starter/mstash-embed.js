// This wrapper is served together with mstash.js as a classic script:
//
//   <script src="https://…/mstash-embed.js" data-app-key="pk_…"></script>
//
// window.mStash is the full createClient() API: signup, login, me, shared, public.
// Optional attributes: data-api-url (defaults to the script's origin) and
// data-persist="session" | "local" to stay signed in across reloads.
(function (global) {
  const script = document.currentScript;
  const src = script?.src ? new URL(script.src) : null;
  const defaultApi = src ? src.origin : "";

  function tokenStore(persist) {
    try {
      if (persist === "session") return global.sessionStorage || null;
      if (persist === "local") return global.localStorage || null;
    } catch {
      // Storage access throws in some privacy modes and sandboxed iframes.
    }
    return null;
  }

  // Called with `new`; returns the wrapped client object.
  function MStashClient({ apiUrl = defaultApi, appKey, token = null, persist = null } = {}) {
    if (typeof appKey !== "string" || !appKey.startsWith("pk_")) {
      throw new Error("MStashClient needs a publishable app key (pk_...)");
    }
    if (typeof token === "string" && token.startsWith("sk_")) {
      throw new Error("Secret keys must not be used in a browser");
    }
    const store = tokenStore(persist);
    const key = `m-stash:token:${appKey}`;
    let saved = null;
    try {
      saved = store ? store.getItem(key) : null;
    } catch {
      saved = null;
    }
    const client = createClient({ api: apiUrl, app: appKey, token: token || saved });
    const remember = () => {
      if (!store) return;
      try {
        if (client.token) store.setItem(key, client.token);
        else store.removeItem(key);
      } catch {
        // Persistence is best-effort.
      }
    };
    const { signup, login, logout, setToken } = client;
    client.signup = async (input) => {
      const result = await signup(input);
      remember();
      return result;
    };
    client.login = async (input) => {
      const result = await login(input);
      remember();
      return result;
    };
    client.logout = () => {
      logout();
      remember();
    };
    client.setToken = (next) => {
      setToken(next);
      remember();
    };
    // Earlier embed method names, kept as aliases.
    client.savePersonal = (type, record) => client.me.create(type, record);
    client.updatePersonal = (type, slug, record) => client.me.update(type, slug, record);
    client.getPersonal = (type, slug) => client.me.get(type, slug);
    client.getShared = (type, slug) => client.shared.get(type, slug);
    client.getPublicShared = (type, slug) => client.public.get(type, slug);
    return client;
  }

  global.MStashClient = MStashClient;
  global.MStashError = MStashError;
  const appKey = script?.dataset.appKey || (src && src.searchParams.get("app")) || "";
  try {
    global.mStash = new MStashClient({
      apiUrl: script?.dataset.apiUrl || defaultApi,
      appKey,
      persist: script?.dataset.persist || null,
    });
  } catch (error) {
    global.mStash = null;
    console.error(
      `[m-stash] ${error.message}. Add data-app-key="pk_…" to the <script> tag; copy it from ${defaultApi || "your m-stash deployment"}/console.`,
    );
  }
})(window);
