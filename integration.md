# Integrate m-stash

m-stash is an ownership layer for application data. It gives a frontend two server-enforced scopes: personal records derived from the signed-in account, and shared app records owned by the deployment. Types are buckets; visibility belongs to each record. A trusted backend can mutate shared records without receiving a user's password or MongoDB access.

For a no-build browser reference, serve [examples/browser/index.html](examples/browser/index.html) from the m-stash deployment itself. It deliberately calls `location.origin`, so the API domain is fixed to the domain hosting the page. The client keeps its bearer token only in memory and demonstrates signup, login, personal resources, and authenticated shared reads.

Set the API URL and your app's publishable key once. One deployment hosts many isolated apps; every request names its app with the `X-M-Stash-App` header (or an `?app=` query parameter for anonymous browser reads).

```sh
export API_URL='https://m-stash.com'
export APP_KEY='pk_...'   # the publishable key returned by POST /v1/apps
```

Apps are created once through the platform control plane with the deployment's `PLATFORM_TOKEN`:

```sh
curl --request POST "$API_URL/v1/apps" \
  --header "Authorization: Bearer $PLATFORM_TOKEN" \
  --header 'Content-Type: application/json' \
  --data '{"slug":"my-app","displayName":"My App","adminEmail":"admin@example.com","adminPassword":"a-long-unique-password"}'
```

The response returns the app record (with its `publishableKey`) and a one-time `secretKey` for trusted backends.

## Register users from a frontend

Registration is intentionally open. Call it from your signup flow with the email, password, and username your product collected.

```sh
curl --request POST "$API_URL/v1/auth/signup" \
  --header "X-M-Stash-App: $APP_KEY" \
  --header 'Content-Type: application/json' \
  --data '{"email":"ada@example.com","password":"a-long-unique-password","username":"ada"}'
```

The response includes a bearer `token`, a `user`, and a personal `namespace`. The same call also establishes an HttpOnly browser session when called from the m-stash origin.

Usernames are normalized to lowercase and must be 3-32 ASCII characters, unique within the app. They start and end with a letter or number, with single hyphens or underscores allowed between name parts. A username is permanent once claimed.
Some names are reserved. Passwords must be 12-72 UTF-8 bytes. Signup conflicts return the existing `error` message and a `code`: `email_taken`, `username_taken`, or `account_conflict` when the conflict cannot be identified.

Use normal login to restore a session:

```sh
curl --request POST "$API_URL/v1/auth/login" \
  --header "X-M-Stash-App: $APP_KEY" \
  --header 'Content-Type: application/json' \
  --data '{"email":"ada@example.com","password":"a-long-unique-password"}'
```

A new app accepts browser requests from any origin, so it works from localhost, CodePen, or a preview deploy right away; an open app never enables credentialed cross-origin cookies, so callers use bearer tokens. Before launch, list your domains (exact origin including port) under **Allowed browser origins** in the app console, and the app accepts only those. That stops other sites from embedding your sign-up or spending your quotas. If the browser says `Failed to fetch` and its console reports CORS, check the app's origin settings. Keyless preflight can succeed even when the actual request is rejected by the app's policy.

## Standalone browser script

One tag, no build step. Load the classic script from your deployment, or copy `/mstash-embed.js` to a CDN or static host. It sets `window.mStash` synchronously to the full `mstash.js` client (`signup`, `login`, `me`, `shared`, `public`, atomic `increment`). It also exposes `window.MStashClient` for more instances and `window.MStashError`. Supply your publishable `pk_...` key; never put a secret key or platform token in browser code. The console's app cards and the vibe lab's **Copy-paste it** list generate this tag with your key filled in.

```html
<script src="https://m-stash.com/mstash-embed.js"
        data-app-key="pk_your_publishable_key"
        data-persist="session"></script>
<script type="module">
  await mStash.signup({ email, password, username });
  await mStash.me.create("profile", {
    slug: "main", title: "Player one", visibility: "private", data: { favoriteMode: "arcade" },
  });
  const { data } = await mStash.me.get("profile", "main");
</script>
```

| Attribute | Meaning |
| --- | --- |
| `data-app-key` | Required publishable key. `?app=pk_...` on the script URL also works. If the key is missing or invalid, the console logs a fix-it hint and `window.mStash` is `null`. |
| `data-api-url` | Defaults to the script's origin. Set it when you host the file on a different CDN. |
| `data-persist` | `session` or `local` keeps the bearer token in `sessionStorage` or `localStorage` so reloads stay signed in. Omitted, the token lives in memory only. Any script on the page can read stored tokens, so persist only on pages you trust. |

Once the app lists **Allowed browser origins**, the page's origin must be one of them (a new app with none accepts any origin). The client sends `credentials: "omit"` and never relies on cross-site cookies. `logout()` only forgets the token locally. A rejected origin returns a readable `403` naming the origin to add. A request that never gets a response rejects with an `MStashError` with `status: 0` and `body.code: "network_error"`.

The earlier method names remain as aliases: `savePersonal` (`me.create`), `updatePersonal` (`me.update`, a full PUT), `getPersonal` (`me.get`), `getShared` (`shared.get`), and `getPublicShared` (`public.get`). Shared writes need an admin session or a trusted backend with the secret key. Additional clients use `new window.MStashClient({ apiUrl, appKey, token, persist })`; a supplied token must be a user bearer token.

### TypeScript, React, and Vue

The same client works in TypeScript, React, and Vue without a separate package:

1. Put the `<script src="https://m-stash.com/mstash-embed.js" data-app-key="pk_…" data-persist="session"></script>` tag in `index.html` (or copy `/mstash.js` next to your source and call `createClient({ api, app, persist: "session" })`).
2. Save `/mstash.d.ts` into `src/` so `window.mStash` and `import type { Resource, ResourcePreview } from "./mstash"` are typed end-to-end.
3. Subscribe to auth changes with `mStash.subscribe(listener)`, which returns an unsubscribe function:
   - **React 18+:** `useSyncExternalStore((cb) => stash ? stash.subscribe(cb) : () => {}, () => stash?.token ?? null, () => null)`
   - **Vue 3:** `if (stash) onUnmounted(stash.subscribe((next) => { token.value = next; }))`
   - **SSR (Next.js / Nuxt):** guard `typeof window !== "undefined"` before reading `window.mStash`, or initialize `createClient({ api, app, persist: "session" })`.

## Verify a token on your backend

```sh
curl -f "$API_URL/v1/auth/verify" \
  --header "X-M-Stash-App: $APP_KEY" \
  --header "Authorization: Bearer $TOKEN"
```

The response contains `active: true` and verified `claims`, including `uid`, `appId`, `emailVerified`, and `expiresAt`. The endpoint rejects tokens belonging to another app. Find the app ID independently by signing in as the builder and matching `publishableKey` in `GET /v1/builder/apps`. Fail closed on any verification error; scope every external database query, update, delete, and vector search to the verified `uid`, never an unverified JWT payload.

A backend-for-frontend can proxy sign-in over HTTPS and keep the bearer token in a Secure, HttpOnly, SameSite cookie; protect state-changing requests against CSRF and apply per-client login limits. If caching verification, never cache past token expiry and consider delayed account-change detection. Signup/login bearer tokens last seven days and are not revoked by browser logout. Bearer tokens are re-checked against their account: a password reset or deleting the user retires every token issued before it (immediately on the server that handled the change, within 30 seconds on other replicas). App owners can delete test users and their personal data under **Inspect data** in the console. Browser cookie sessions have separate access tokens and CSRF-protected `POST /v1/auth/refresh` and `POST /v1/auth/logout` endpoints. Allow for slow cold starts. When testing token tampering, change a middle signature character or the payload: changing the final base64url character might only alter unused padding bits.

## Email verification and password reset

Available when the deployment configures email (`capabilities.email.enabled` in `/.well-known/m-stash.json`) and the app is not a sandbox; the request endpoints return `503` otherwise. Verification never gates sign-in, so you can adopt it without touching existing users. Confirm on an explicit user action, not on page load, so mail scanners that open links can't verify an address.

```js
// Resend a verification link to the signed-in user (no email = "me").
await stash.requestEmailVerification();
// Or, signed out: always answers generically, never revealing whether the account exists.
await stash.requestEmailVerification({ email, redirectUrl: "https://myapp.example/verify" });

// Forgot password.
await stash.requestPasswordReset({ email, redirectUrl: "https://myapp.example/reset" });
```

Links land on this deployment's hosted `/verify-email` and `/reset-password` pages unless you pass `redirectUrl`, which must be one of the app's allowed origins. On your own page, read the `token` query parameter once, remove it from the address bar, and confirm it:

```js
const token = new URLSearchParams(location.search).get("token");
history.replaceState(null, "", location.pathname);
await stash.confirmEmailVerification({ token });            // ev_… links
await stash.confirmPasswordReset({ token, password: next }); // pr_… links
```

Tokens are single use, bound to the app and the address they were sent to, and expire after 24 hours (`ev_`) or 1 hour (`pr_`). A reset sets the password, marks the email verified, ends every refresh session, and retires every bearer token issued before it. `user.emailVerified` appears on signup, login, and confirm responses, and `claims.emailVerified` on `GET /v1/auth/verify`.

## Personal namespace API

Personal resources are automatically scoped to the authenticated caller. Do not submit an owner ID or namespace ID.

```sh
export TOKEN='token from signup or login'

curl --request POST "$API_URL/v1/me/resources/profile" \
  --header "X-M-Stash-App: $APP_KEY" \
  --header "Authorization: Bearer $TOKEN" \
  --header 'Content-Type: application/json' \
  --data '{
    "slug":"main",
    "title":"Ada",
    "summary":"Application profile",
    "content":"# Ada",
    "data":{"theme":"sunset"},
    "visibility":"private"
  }'
```

Use any valid type: `profile`, `preference`, `save`, `submission`, `portfolio`, or a product-specific term. Types are 3-32 lowercase letters, numbers, and hyphens; slugs are 3-64 characters using the same alphabet.

```text
GET    /v1/me/namespace
PUT    /v1/me/namespace
GET    /v1/me/resources/{type}?limit=20
GET    /v1/me/resources/{type}/{slug}
PUT    /v1/me/resources/{type}/{slug}
PATCH  /v1/me/resources/{type}/{slug}
DELETE /v1/me/resources/{type}/{slug}
```

Personal visibility is `private` or `public`. Public records resolve at `/{username}/{type}/{slug}` only if the personal namespace is public too.
Single-record responses wrap the record in `data`, so its payload is `response.data.data`. `PUT` returns 404 for a missing record and replaces all writable fields, including the complete `data` object. Use `POST` to create a missing record and handle a concurrent 409 before retrying; `PATCH` supports atomic increments only.

## Shared application API

Each app has one shared scope for records the application owns: app name and version, configuration, feature flags, catalogs, leaderboards, announcements, and precomputed results. Types are reusable buckets; an administrator can keep one record private while publishing another in the same bucket.

```text
GET    /v1/shared/namespace
GET    /v1/shared/resources/{type}?limit=20
GET    /v1/shared/resources/{type}/{slug}
POST   /v1/shared/resources/{type}
PUT    /v1/shared/resources/{type}/{slug}
PATCH  /v1/shared/resources/{type}/{slug}
DELETE /v1/shared/resources/{type}/{slug}
```

Every authenticated user may read shared records marked `authenticated` or `public`. Administrators may read all shared records and write any of them. Writes can also use the app's `secretKey` (`export APP_SECRET='sk_...'`):

```sh
curl --request PUT "$API_URL/v1/shared/resources/leaderboard/weekly" \
  --header "X-M-Stash-App: $APP_KEY" \
  --header "Authorization: Bearer $APP_SECRET" \
  --header 'Content-Type: application/json' \
  --data '{
    "title":"Weekly leaderboard",
    "summary":"Server-computed scores",
    "content":"Updated by the scoring worker.",
    "data":{"entries":[{"username":"ada","score":9001}]},
    "visibility":"authenticated"
  }'
```

The app secret key is mutation-only: it cannot read shared resources, call personal routes, or act as a user. Keep it only in trusted backend infrastructure.

### Atomic increment

`PATCH` applies a race-free `$inc` to a single numeric `data.*` field, so concurrent writers never lose updates the way read-modify-write through `PUT` does. The field path must be under `data.`, and `by` may be any integer or float (negative to decrement). The updated resource is returned.

```sh
curl --request PATCH "$API_URL/v1/me/resources/save/slot-one" \
  --header "Authorization: Bearer $TOKEN" \
  --header 'Content-Type: application/json' \
  --data '{"op":"increment","field":"data.score","by":10}'
```

The field is created from the delta if absent; incrementing a non-numeric field returns `409`.

### Querying, search, and count

List endpoints (`GET /v1/me/resources/{type}` and the shared equivalent) accept optional query parameters that always compose with — and can only narrow — the ownership and visibility scope.

- `?filter=<json>` — a safe MQL subset. Allowed operators are `$eq $ne $gt $gte $lt $lte $in $nin $and $or $not`; fields are limited to `data.*` plus `slug`, `visibility`, `createdAt`, and `updatedAt`. Timestamps use RFC3339 strings. Anything else (`$where`, `$regex`, `$lookup`, raw sub-documents, other fields) is rejected.
- `?q=<text>` — full-text search over `title`, `summary`, and `content`, ranked by relevance; each result carries a `score`.
- `?count=1` — returns `{"data":{"count":N}}` for the current scope and filter instead of a page.

```sh
curl --get "$API_URL/v1/shared/resources/leaderboard" \
  --header "Authorization: Bearer $TOKEN" \
  --data-urlencode 'filter={"data.score":{"$gte":1000}}'

curl --get "$API_URL/v1/shared/resources/announcement" \
  --header "Authorization: Bearer $TOKEN" \
  --data-urlencode 'q=release notes'
```

### Webhooks

When the deployment runs with `WEBHOOK_DELIVERY=true`, a worker drains the transactional outbox and delivers each event to the owning app's registered endpoints. Registration is admin-only (`/v1/shared/webhooks`) and scoped to the app; the signing secret is returned exactly once at creation.

```sh
curl --request POST "$API_URL/v1/shared/webhooks" \
  --header "X-M-Stash-App: $APP_KEY" \
  --header "Authorization: Bearer $ADMIN_TOKEN" \
  --header 'Content-Type: application/json' \
  --data '{"url":"https://example.com/hook","eventTypes":["m-stash.resources"]}'
```

`eventTypes` entries match by exact type (`m-stash.resources.increment.v1`), dotted prefix (`m-stash.resources`), or `*`. Each delivery is a `POST` of the event JSON with `X-M-Stash-Event-Id`, `X-M-Stash-Event-Type`, and an HMAC-SHA256 `X-M-Stash-Signature: sha256=<hex>` over the raw body. Delivery is at-least-once (dedupe on the event id); failures retry with exponential backoff and dead-letter after `WEBHOOK_MAX_ATTEMPTS`.

Shared visibility has three values:

| Value | Who can read it |
| --- | --- |
| `private` | App administrators only. |
| `authenticated` | Any signed-in user. |
| `public` | Anyone via `/v1/public/shared/resources/{type}/{slug}`. |

## Public routes

The embedded UI exposes public app data without a username at `/public`. Browse a typed shared-data bucket at `/public/{type}` and an individual public record at `/public/{type}/{slug}`. An administrator creates the bucket by using a shared resource type, then chooses `public` visibility for each record that should appear there.

Anonymous API reads still need to name the app. Send the `X-M-Stash-App` header, or add `?app=$APP_KEY` to the URL for plain browser calls that cannot set headers:

```sh
curl "$API_URL/v1/public/ada/profile/main" --header "X-M-Stash-App: $APP_KEY"
curl "$API_URL/v1/public/shared/resources/announcement/release-notes?app=$APP_KEY"
```

Public collection endpoints use cursor pagination. Pass `page.nextCursor` as `cursor`; limits range from 1 through 100.

## Verify and operate

```sh
curl "$API_URL/v1/auth/verify" --header "X-M-Stash-App: $APP_KEY" --header "Authorization: Bearer $TOKEN"
curl "$API_URL/.well-known/m-stash.json"
curl "$API_URL/healthz"
curl "$API_URL/readyz"
```

Every signup and mutation uses a MongoDB transaction and writes a durable outbox event in the same commit. Run MongoDB as a replica set or sharded cluster.
