# Build a new app on m-stash

Sign-up, login, and private per-user data in one HTML file. No database, no security rules, no build step.

> Running your own deployment? See [quickstart.md](quickstart.md) to deploy it first.

## 1. Get a publishable key

A publishable key (`pk_…`) names your app and is safe in browser code. Get one from any of these:

- **Console:** open `/console` on your deployment. Every app card has an **Add to any HTML page** line with the tag ready to copy, and **Test and connect → Drop-in script** has a downloadable demo page.
- **Vibe lab:** describe an app on the home page. The result's **Copy-paste it** list starts with the script tag, filled in with a live sandbox key.
- **Terminal**, on deployments with the try-it sandbox enabled. You get a throwaway app that accepts any origin:

  ```sh
  curl -X POST https://m-stash.com/v1/try   # → { "publishableKey": "pk_…", "expiresAt": "…" }
  ```

## 2. Add one script tag

```html
<script src="https://m-stash.com/mstash-embed.js" data-app-key="pk_…" data-persist="session"></script>
```

That gives the page `window.mStash`, the full zero-dependency client. `data-persist="session"` keeps the user signed in across reloads. Leave it out to keep the token in memory only.

## 3. Sign a user up and save data that belongs to them

```html
<script type="module">
  await mStash.signup({ email: "ada@example.com", password: "a-long-unique-password", username: "ada" });

  await mStash.me.create("notes", {
    slug: "first",
    title: "Hello",
    visibility: "private",
    data: { mood: "great" },
  });

  const { data } = await mStash.me.list("notes"); // only Ada's notes, enforced by the server
</script>
```

Your users sign up in *your* app; they never need an m-stash account. The server derives the owner from the token, so the browser never picks an owner or sees the database.

That's the whole move.

## If it fails

Errors are `MStashError`s with a readable `message`, an HTTP `status`, and the parsed `body`.

| You see | Fix |
| --- | --- |
| `[m-stash] … publishable app key` in the console | Add `data-app-key="pk_…"` to the script tag. |
| `Origin … is not allowed for this application` | Add the page's exact origin, including port, under **Allowed browser origins** in the console. |
| `status: 0`, `Could not reach m-stash` | Check the deployment URL in `src`; the request never got a response. |
| `401` after a reload | The token expired. Call `mStash.login(...)` again. |

## Next

- TypeScript, React, or Vue: keep the same `<script>` tag in `index.html`, save `/mstash.d.ts` in `src/` for types, and wire auth state with `mStash.subscribe(listener)` (`useSyncExternalStore` in React, `ref` + `onUnmounted` in Vue). See [integration.md](integration.md#typescript-react-and-vue).
- Bundler, TypeScript, or Node: `import { createClient } from "https://m-stash.com/mstash.js"`, with `persist: "session"` and types at `/mstash.d.ts`. See [the README](README.md#api-surface).
- `visibility`: `private` (owner only), `authenticated` (any signed-in user, shared records only), or `public` (anyone, served at `/{username}/{type}/{slug}`).
- Public data (`mStash.public.list(type)`), shared app config, and atomic counters (`mStash.me.increment(type, slug, "likes")`): [integration.md](integration.md).
- Raw HTTP shapes, a backend with the secret key, and token verification: [integration.md](integration.md).

Stash it. ’Stache it.
