// Copy-paste builders for the no-build path: one <script> tag exposes
// window.mStash, and a single-file demo page shows the full auth + private-data
// loop. Everything is generated from a live API origin and publishable key.

function escapeHTML(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

function trimOrigin(base: string): string {
  return base.replace(/\/+$/, "")
}

export function embedTag(base: string, pk: string, { persist = false } = {}): string {
  const src = `${trimOrigin(base)}/mstash-embed.js`
  return `<script src="${escapeHTML(src)}" data-app-key="${escapeHTML(pk)}"${persist ? ' data-persist="session"' : ""}></script>`
}

export function embedUsage(base: string, pk: string): string {
  return [
    embedTag(base, pk, { persist: true }),
    `<script type="module">`,
    `  await mStash.signup({ email, password, username }); // or mStash.login({ email, password })`,
    `  await mStash.me.create("notes", { slug: "first", title: "Hello", visibility: "private" });`,
    `  const { data } = await mStash.me.list("notes"); // only this user's notes`,
    `</script>`,
  ].join("\n")
}

export function moduleUsage(base: string, pk: string): string {
  const api = trimOrigin(base)
  return [
    `import { createClient } from ${JSON.stringify(`${api}/mstash.js`)};`,
    ``,
    `const stash = createClient({ api: ${JSON.stringify(api)}, app: ${JSON.stringify(pk)}, persist: "session" });`,
    `await stash.signup({ email, password, username });`,
    `await stash.me.create("notes", { slug: "first", title: "Hello", visibility: "private" });`,
    `const { data } = await stash.me.list("notes");`,
  ].join("\n")
}

export function typescriptUsage(base: string, pk: string): string {
  const api = trimOrigin(base)
  return [
    `// 1. In index.html: ${embedTag(api, pk, { persist: true })}`,
    `// 2. Save ${api}/mstash.d.ts in src/ so window.mStash is typed.`,
    `import type { Resource } from "./mstash";`,
    ``,
    `type Note = { body: string };`,
    ``,
    `const stash = window.mStash;`,
    `if (!stash) throw new Error("Missing data-app-key on mstash-embed.js");`,
    ``,
    `await stash.signup({ email, password, username });`,
    `await stash.me.create<Note>("notes", {`,
    `  slug: "first", title: "Hello", visibility: "private", data: { body: "Typed per-user record" },`,
    `});`,
    `const { data }: { data: Resource<Note> } = await stash.me.get<Note>("notes", "first");`,
  ].join("\n")
}

export function reactUsage(base: string, pk: string): string {
  const api = trimOrigin(base)
  return [
    `// 1. In index.html: ${embedTag(api, pk, { persist: true })}`,
    `// 2. Save ${api}/mstash.d.ts in src/ for typed window.mStash & hooks.`,
    `import { useEffect, useState, useSyncExternalStore } from "react";`,
    `import type { ResourcePreview } from "./mstash";`,
    ``,
    `const stash = typeof window !== "undefined" ? window.mStash : null;`,
    `const subscribe = (cb: () => void) => (stash ? stash.subscribe(cb) : () => {});`,
    ``,
    `export function NotesApp() {`,
    `  const token = useSyncExternalStore(subscribe, () => stash?.token ?? null, () => null);`,
    `  const [notes, setNotes] = useState<ResourcePreview[]>([]);`,
    ``,
    `  useEffect(() => {`,
    `    if (stash && token) stash.me.list("notes").then((res) => setNotes(res.data));`,
    `    else setNotes([]);`,
    `  }, [token]);`,
    ``,
    `  if (!stash) return <p>Add data-app-key to the m-stash script tag.</p>;`,
    `  if (!token) return <button onClick={() => stash.login({ email, password })}>Log in</button>;`,
    `  return (`,
    `    <>`,
    `      <button onClick={() => stash.logout()}>Log out</button>`,
    `      <ul>{notes.map((n) => <li key={n.slug}>{n.title}</li>)}</ul>`,
    `    </>`,
    `  );`,
    `}`,
  ].join("\n")
}

export function vueUsage(base: string, pk: string): string {
  const api = trimOrigin(base)
  return [
    `<!-- 1. In index.html: ${embedTag(api, pk, { persist: true })} -->`,
    `<!-- 2. Save ${api}/mstash.d.ts in src/ for typed window.mStash. -->`,
    `<script setup lang="ts">`,
    `import { onUnmounted, ref, watchEffect } from "vue";`,
    `import type { ResourcePreview } from "./mstash";`,
    ``,
    `const stash = typeof window !== "undefined" ? window.mStash : null;`,
    `const token = ref<string | null>(stash?.token ?? null);`,
    `const notes = ref<ResourcePreview[]>([]);`,
    ``,
    `if (stash) onUnmounted(stash.subscribe((next) => { token.value = next; }));`,
    `watchEffect(async () => {`,
    `  notes.value = stash && token.value ? (await stash.me.list("notes")).data : [];`,
    `});`,
    `</script>`,
    ``,
    `<template>`,
    `  <p v-if="!stash">Add data-app-key to the m-stash script tag.</p>`,
    `  <button v-else-if="!token" @click="stash.login({ email, password })">Log in</button>`,
    `  <div v-else>`,
    `    <button @click="stash.logout()">Log out</button>`,
    `    <ul><li v-for="n in notes" :key="n.slug">{{ n.title }}</li></ul>`,
    `  </div>`,
    `</template>`,
  ].join("\n")
}

// integrationDoc is a self-contained markdown brief for the script-tag path,
// meant to be pasted into an LLM or committed next to the page that uses it.
export function integrationDoc(base: string, pk: string, appName: string): string {
  const api = trimOrigin(base)
  const name = appName.trim() || "My app"
  return [
    `# ${name} — m-stash integration`,
    ``,
    `Paste this file into your AI assistant (or save it in your repo) and ask it to build features.`,
    `m-stash is the whole backend: sign-up, login, and ownership-scoped records. There is no database or security rules to write.`,
    ``,
    `## Connection`,
    ``,
    `- API base: \`${api}\``,
    `- Publishable key (safe in browser code): \`${pk}\``,
    `- TypeScript types: ${api}/mstash.d.ts`,
    ``,
    `## Add to any HTML page (or Vite/React/Vue \`index.html\`)`,
    ``,
    "```html",
    embedTag(api, pk, { persist: true }),
    "```",
    ``,
    `This exposes \`window.mStash\` and keeps the login for this browser tab. Save \`${api}/mstash.d.ts\` in \`src/\` to type \`window.mStash\` in TypeScript, React, and Vue. With a bundler or Node 18+:`,
    ``,
    "```js",
    moduleUsage(api, pk),
    "```",
    ``,
    `## Reactive frameworks (React / Vue / SSR)`,
    ``,
    `- \`mStash.subscribe(listener)\` fires whenever \`mStash.token\` changes (\`signup\`, \`login\`, \`logout\`, \`setToken\`) and returns an unsubscribe function.`,
    `- React 18+: \`const token = useSyncExternalStore((cb) => stash ? stash.subscribe(cb) : () => {}, () => stash?.token ?? null, () => null)\`.`,
    `- Vue 3: \`if (stash) onUnmounted(stash.subscribe((next) => { token.value = next; }))\`.`,
    `- Guard \`typeof window !== "undefined"\` in SSR frameworks (Next.js / Nuxt), or use \`createClient({ api, app, persist: "session" })\`.`,
    ``,
    `## Client API`,
    ``,
    `- \`mStash.signup({ email, password, username })\` → \`{ token, user, namespace }\`. Password 12+ characters; username 3–32 lowercase letters or digits with single - or _ separators.`,
    `- \`mStash.login({ email, password })\`, \`mStash.logout()\`, \`mStash.token\` (\`null\` when signed out), \`mStash.subscribe(fn)\`.`,
    `- \`mStash.me.list(type, { limit, cursor })\`, \`.get(type, slug)\`, \`.create(type, { slug, title, visibility, data })\`, \`.update(type, slug, record)\`, \`.increment(type, slug, field, by)\`, \`.remove(type, slug)\` — the signed-in user's own records.`,
    `- \`mStash.shared.*\` — the same methods for app-wide records. Any signed-in user reads; only the app owner writes.`,
    `- \`mStash.public.list(type)\`, \`.get(type, slug)\`, \`.user(username, type, slug?)\` — anonymous reads, no login.`,
    `- Failures throw \`MStashError\` with \`.status\` and \`.body.error\`. On 401, call \`mStash.logout()\` and show the login form.`,
    ``,
    `## A record`,
    ``,
    "```json",
    `{ "slug": "unique-per-type", "title": "Human title", "visibility": "private", "data": { "anyField": "value" } }`,
    "```",
    ``,
    `\`visibility\` is \`private\` (owner only, default), \`authenticated\` (any signed-in user; shared records only), or \`public\` (anyone).`,
    ``,
    `## Rules (do not break)`,
    ``,
    `- Use the client above instead of hand-written fetch. If you must call the API directly, send \`X-M-Stash-App: ${pk}\`, \`Authorization: Bearer <token>\`, and \`credentials: "omit"\`.`,
    `- NEVER put a secret key (\`sk_...\`) in browser code. It is server-only.`,
    `- The server scopes every record to the token's user. Don't add client-side owner checks or work around a 401/403.`,
    `- Use \`increment\` for counters; never read-modify-write.`,
    `- A new app accepts any browser origin. Once **Allowed browser origins** are set in the m-stash console, the page's origin must be listed, or requests fail with 403 "Origin … is not allowed".`,
    ``,
  ].join("\n")
}

export function demoPage(base: string, pk: string, appName: string): string {
  const name = escapeHTML(appName.trim() || "My app")
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${name} · m-stash demo</title>
  ${embedTag(base, pk, { persist: true })}
  <style>
    [hidden] { display: none !important; }
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; color: #1b2a2f; }
    form { display: grid; gap: .5rem; margin: 1rem 0; }
    input, button { font: inherit; padding: .5rem .7rem; border-radius: 6px; border: 1px solid #b8c4c8; }
    button { cursor: pointer; background: #0b5d4b; color: #fff; border: 0; }
    button.link { background: none; color: #0b5d4b; padding: 0; text-decoration: underline; }
    .row { display: flex; gap: .5rem; }
    .row > input { flex: 1; }
    #error { color: #b3261e; min-height: 1.5em; }
  </style>
</head>
<body>
  <h1>${name}</h1>
  <p>Private notes. Each account sees only its own; the server enforces it.</p>

  <form id="auth">
    <input name="email" type="email" placeholder="Email" autocomplete="email" required>
    <input name="password" type="password" placeholder="Password (12+ characters)" minlength="12" autocomplete="current-password" required>
    <input name="username" placeholder="Username (sign-up only)" autocomplete="username">
    <div class="row"><button value="signup">Sign up</button><button value="login">Log in</button></div>
  </form>

  <section id="app" hidden>
    <p>Signed in. <button class="link" id="logout" type="button">Log out</button></p>
    <form id="add" class="row">
      <input name="text" placeholder="Write a private note" maxlength="200" required>
      <button>Save</button>
    </form>
    <ul id="notes"></ul>
  </section>
  <p id="error" role="alert"></p>

  <script type="module">
    const $ = (id) => document.getElementById(id);
    const show = (error) => { $("error").textContent = error ? error.message : ""; };

    async function render() {
      const signedIn = Boolean(mStash.token);
      $("auth").hidden = signedIn;
      $("app").hidden = !signedIn;
      if (!signedIn) return;
      try {
        const { data } = await mStash.me.list("notes");
        $("notes").replaceChildren(...data.map((note) => Object.assign(document.createElement("li"), { textContent: note.title })));
      } catch (error) {
        if (error.status === 401) { mStash.logout(); return render(); }
        show(error);
      }
    }

    $("auth").addEventListener("submit", async (event) => {
      event.preventDefault();
      show();
      const form = new FormData(event.target);
      const email = form.get("email"), password = form.get("password");
      try {
        if (event.submitter?.value === "login") await mStash.login({ email, password });
        else await mStash.signup({ email, password, username: form.get("username") });
        render();
      } catch (error) { show(error); }
    });

    $("add").addEventListener("submit", async (event) => {
      event.preventDefault();
      show();
      const input = event.target.elements.text;
      try {
        await mStash.me.create("notes", { slug: "note-" + Date.now().toString(36), title: input.value, visibility: "private" });
        input.value = "";
        render();
      } catch (error) { show(error); }
    });

    $("logout").addEventListener("click", () => { mStash.logout(); render(); });
    render();
  </script>
</body>
</html>
`
}
