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
    `const stash = createClient({ api: ${JSON.stringify(api)}, app: ${JSON.stringify(pk)} });`,
    `await stash.signup({ email, password, username });`,
    `await stash.me.create("notes", { slug: "first", title: "Hello", visibility: "private" });`,
    `const { data } = await stash.me.list("notes");`,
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
