# m-stash

**Give your AI-built app sign-up, login, and private per-user data—without wiring a database or writing security rules.**

m-stash is a small, self-hostable, multi-tenant API between your app and MongoDB. One deployment hosts many isolated apps, plus ephemeral sandboxes a visitor can try and then keep. Your users sign up in your product with email and password, or with GitHub and Google when you configure those providers. m-stash derives record ownership from their authenticated identity and enforces access on every request. MongoDB stays off the client.

Use it for profiles, preferences, game saves, and app-wide configuration. Personal records belong to users; shared records belong to the app. New records are private by default, with deliberate options for signed-in or public access.

**Start building:** new here? The [5-minute build guide](quick.md) adds sign-up and private per-user data to any page with one `<script>` tag. To run your own instance, follow the [Quickstart](quickstart.md) to deploy m-stash and provision an app. The [hosted site](https://m-stash.com/discover) is a demo, not a developer-account portal; app provisioning uses a platform token. See [What's New](WHATSNEW.md) for release highlights.

## Applications

One deployment hosts many isolated applications. Each app is created once through the platform control plane and receives two keys:

- A **publishable key** (`pk_…`) identifies the app. It is safe in frontend code and is sent on every request in the `X-M-Stash-App` header (or an `?app=` query parameter for anonymous browser calls).
- A **secret key** (`sk_…`) is a backend-only credential for shared-resource mutations. It is shown once at creation and stored only as a hash.

Data is isolated per app by construction: usernames, emails, namespaces, resources, and webhooks are all scoped to the owning app, so one app can never read or write another app's data. MongoDB stays invisible to the application developer.

```sh
curl --request POST "$API_URL/v1/apps" \
  --header "Authorization: Bearer $PLATFORM_TOKEN" \
  --header 'Content-Type: application/json' \
  --data '{"slug":"my-app","displayName":"My App","adminEmail":"admin@example.com","adminPassword":"use-a-long-unique-password"}'
```

The response returns the app record (including its `publishableKey`) and the one-time `secretKey`.

## The model

m-stash has two deliberately separate scopes:

| Plane | Provisioning | What it controls |
| --- | --- | --- |
| **Personal scope** | Open `POST /v1/auth/signup`, or OAuth when a provider is configured | A user claims one immutable username (unique within the app) and owns the records in their scope. |
| **Shared app scope** | Created per app during provisioning (`POST /v1/apps`) | The app's administrator manages app records for every user without claiming a public username. |

A signup creates a user, personal namespace, and owner membership in one MongoDB transaction, all scoped to the request's app. The caller never supplies an owner ID, namespace ID, or app ID. An administrator is an authentication principal with an `admin` role in its app; it may also be a normal registered user, but m-stash never invents a personal namespace for it.

## Data scopes

### Personal data

Each registered account gets a stable route such as `/alex`. Its typed resources live at `/alex/profile/main`, `/alex/save/slot-one`, or `/alex/portfolio/demo`.

- Only the owner can read or write the authenticated personal API.
- Personal resources are `private` or `public`.
- A public resource is visible only when the personal namespace is public.

### Shared app data

Every deployment has one managed shared scope for application-controlled data. It is the home for facts shared by the whole app: an app name and version, configuration, feature flags, catalogs, leaderboards, announcements, and server-computed results. Deployment administrators and trusted services own this data; users consume the visibility level the deployment publishes.

Types are reusable data buckets, such as `config`, `feature-flag`, `catalog`, or `leaderboard`. Visibility belongs to each record, not the bucket: an administrator can keep one `config` record private while publishing another. Public deployment records have human routes at `/public/{type}/{slug}` in the embedded UI and anonymous API routes at `/v1/public/shared/resources/{type}/{slug}`. Browse a public bucket at `/public/{type}` or `/v1/public/shared/resources/{type}`.

- Every signed-in user may read `authenticated` and `public` shared resources.
- Only an administrator or trusted backend service may write shared resources.
- `private` shared resources are visible only to administrators.
- `public` shared resources are available on named anonymous routes.

A per-app `secretKey` can be supplied to a trusted backend for shared resource mutations only. It cannot read resources or access a personal namespace.

## API surface

| Route | Purpose |
| --- | --- |
| `POST /v1/apps` | Platform-only: provision an app and return its publishable + secret keys. Requires `PLATFORM_TOKEN`. |
| `POST /v1/auth/signup` | Open registration: account + immutable personal namespace. |
| `POST /v1/auth/login` | Email/password login with bearer token and browser session. |
| `GET /v1/auth/verify` | Verify a bearer token for the selected app and return its claims, including `uid`, `appId`, and `emailVerified`. |
| `POST /v1/auth/verify-email/request` | Mail a single-use verification link. With `{ email }` it is anonymous and always answers generically; with no email it resends to the signed-in user. Optional `redirectUrl` must be an allowed origin. `503` until email is configured. |
| `POST /v1/auth/verify-email/confirm` | Redeem `{ token }` (`ev_…`, 24 hours, single use) and mark the account's email verified. |
| `POST /v1/auth/password-reset/request` | Mail a single-use reset link for `{ email }`. Always answers generically, so it never reveals whether an account exists. `503` until email is configured. |
| `POST /v1/auth/password-reset/confirm` | Redeem `{ token, password }` (`pr_…`, 1 hour, single use): sets the password, verifies the email, and ends every refresh session. |
| `GET /v1/auth/providers` | Lists configured social-login providers (`github`, `google`). Empty when none are set. |
| `GET /v1/auth/oauth/{provider}/start` | Begins OAuth2 + PKCE. Full-page navigation, not `fetch`. Query: `app` (publishable key) and `redirect_uri`. |
| `POST /v1/auth/oauth/exchange` | Trades the one-time `oauth_code` from the callback for a bearer token and browser session. |
| `GET` / `POST` / `DELETE /v1/me/identities…` | Authenticated: list, link, and unlink social providers. Unlinking the last sign-in method is refused. |
| `GET` / `PUT /v1/me/namespace` | Read or present the caller's personal namespace. |
| `GET` / `POST /v1/me/resources/{type}` | List or create personal resources. List supports `?filter=`, `?q=`, `?sort=`, `?include=`/`?select=`, `?count=1`, and (when enabled) `?semantic=`, all over closed allow-lists. |
| `GET` / `PUT` / `PATCH` / `DELETE /v1/me/resources/{type}/{slug}` | Work with a personal resource. `PUT ?upsert=1` creates-or-replaces; `PATCH` applies one atomic `data.*`-scoped change (`increment`, or `merge`/`unset`/`toggle`/`addToSet`/`pull`/`push`). |
| `GET /v1/me/stream` | Server-Sent Events stream of changes in the caller's namespace (`created`/`updated`/`removed`/`reaction`), backed by a MongoDB Change Stream. `503` when `REALTIME` is off. |
| `GET /v1/shared/namespace` | Read shared scope metadata as an authenticated user. |
| `GET` / `POST /v1/shared/resources/{type}` | Read shared data; writes require admin or the app's secret key (`POST`/`PUT`/`PATCH`/`DELETE` only — a secret key cannot read). List supports the same query params as personal lists. |
| `GET` / `PUT` / `PATCH` / `DELETE /v1/shared/resources/{type}/{slug}` | Work with one shared resource (same `?upsert=1` and `PATCH` verbs as personal resources). |
| `POST` / `DELETE /v1/shared/resources/{type}/{slug}/reactions/{kind}` | Add or remove the caller's idempotent reaction to a visible record; maintains a transactional per-kind counter. The only cross-user write — no follower graph, no comments. |
| `GET /v1/shared/stream` | SSE stream of shared-scope changes, shaped to exactly what the viewer may see (an update out of view arrives as `removed`). `503` when `REALTIME` is off. |
| `GET` / `POST /v1/shared/webhooks`, `DELETE /v1/shared/webhooks/{id}` | Admin-only: register, list, and remove HMAC-signed outbox event webhooks. |
| `GET /v1/public/{username}/{type}/{slug}` | Read one public personal resource. |
| `GET /v1/public/shared/resources/{type}/{slug}` | Read one public shared resource. |
| `GET /v1/public/feed/{type}` | Anonymous, read-only, newest-first feed of public records in public personal namespaces, each stamped with its author. A cross-user read only. |
| `POST /v1/try` | Start a blank live sandbox (when `TRY_SANDBOX=on`). Returns a publishable key, an expiry, and a one-time claim token. |
| `POST /v1/builder/auth/signup` | Self-serve builder account (when `BUILDER_SIGNUP=open`). Returns a session on the free plan. |
| `POST /v1/builder/auth/verify-email/{request,confirm}`, `POST /v1/builder/auth/password-reset/{request,confirm}` | The same verification and reset flows for builder-console accounts. Links always land on this deployment's `/verify-email?console=1` and `/reset-password?console=1`. |
| `GET /mstash.js` | The zero-dependency client (browsers and Node 18+), importable from any origin: `import { createClient } from "https://<deployment>/mstash.js"`. Supports `persist: "session" \| "local"` and `subscribe(listener)` for React/Vue state. |
| `GET /mstash-embed.js` | One-tag browser setup: `<script src="https://<deployment>/mstash-embed.js" data-app-key="pk_…"></script>` exposes the full client as `window.mStash`. Optional `data-api-url` and `data-persist`. See [integration.md](integration.md#standalone-browser-script). |
| `GET /mstash.d.ts` | TypeScript declarations for `mstash.js` and `window.mStash`. Save it in `src/` or next to `mstash.js` and types are picked up automatically, including your own record shapes: `stash.me.get<Note>("notes", "first")`. `/mstash.js` also points to it with an `X-TypeScript-Types` header for Deno. |
| `GET /v1/tutorials`, `/v1/tutorials/{slug}`, `/v1/tutorials/{slug}.md` | Step-by-step tutorials from `tutorials/*.md`, stamped with this deployment's origin. Rendered at `/tutorials`. |
| `GET /v1/stats` | Public, aggregate counts (registered stashers, live apps, records, recent vibes) when `PUBLIC_STATS` is on. Counts only. |
| `GET /v1/auth/oauth/{provider}/start?console=1&next=/console…` | Builder console social login (GitHub/Google). Uses the same registered callback; new accounts follow `BUILDER_SIGNUP` and its daily cap, and an existing password builder is never adopted. Finish with `POST /v1/builder/auth/oauth/exchange { code }`. |
| `GET` / `PUT /v1/builder/apps/{id}/owner` | List or set an owned app's owner login (its in-app admin). Replaces a vibe sandbox's generated owner, resets an existing owner's password, or adds one. A replaced or reset login stops working at once: its sessions are revoked and admin, builder, and operator bearer tokens issued before the change are refused. |
| `POST /v1/builder/apps/claim` | Keep a sandbox as a live app. Needs a builder session and the sandbox's claim token; the `pk_` and all data stay, and a new secret key is returned once. |
| `GET /v1/builder/apps/{id}/export` | Owner-only: download a portable JSONL bundle of the app's namespaces, records, memberships, and reactions (canonical MongoDB Extended JSON). Your data is always yours. |
| `GET` / `PUT` / `DELETE /v1/builder/apps/{id}/mongo`, `POST …/mongo/migrate` | Owner-only "graduate to Atlas": connect a BYO Atlas connection string (verified, then encrypted at rest and never echoed back), read its status, or copy the app's data into your own cluster (upsert by `_id`). |

Social login is optional. When GitHub or Google credentials are set, `/login` and `/signup` offer those providers. Send the browser to `/v1/auth/oauth/{provider}/start`; the user comes back to `redirect_uri?oauth_code=otc_…`, and the app exchanges that code within 60 seconds. The code is single-use, the JWT never travels in a URL, and `redirect_uri` must be this deployment's origin or an allowed origin. Client secrets stay in environment variables. The security model is written up in [blog-auth.md](blog-auth.md).

See [integration.md](integration.md) for request examples and [quickstart.md](quickstart.md) to deploy the service.

## Vibe lab

`/vibe` is an unauthenticated playground for feeling out m-stash before you write any code. Launch one of the curated **recipes**, or describe an app — say, "a habit tracker with private streaks and a public profile" — and m-stash sketches a data model, hands back copy-paste snippets, and spins up a **live sandbox** that runs against the real API: sign in with a throwaway account, save records, and watch ownership get enforced on every request. The lab (and `GET /v1/vibe/recipes`) unlocks whenever `TRY_SANDBOX=on` **or** `GEMINI_API_KEY` is set, and returns `404` only when both are off. Recipes and deterministic blueprints need no model key; a `GEMINI_API_KEY` adds AI-authored specs on top.

Everything is URL-powered. Share the link, download a `.zip` starter, or open the plan behind the floating `</>` button. Shares (link, live demo, and starter) expire on their own — `72h` by default, capped at 5 days — and MongoDB reclaims them with a TTL index. The app idea is length-limited and sanitized, and the model is told to treat it as untrusted input, so the prompt-injection surface stays small. If the model is unavailable or past the daily cap, the lab answers from built-in blueprints instead of erroring out.

### The vibe flywheel

Every generation feeds the next one:

- **Self-repair** — the validator records every fix it had to make (a dropped section, an unknown field kind, an owner section with no samples, ...). When it finds any, the model gets one repair turn with those findings, and whichever spec has fewer issues ships. A repair can only improve the result.
- **Reference designs** — each idea is matched against the curated recipes and, while `VIBE_LEARN` is on, the apps people actually claimed. The best one or two matches go into the prompt as examples. Claimed apps contribute section and field structure only: never names, ideas, or records.
- **Refine** — on a live vibe, describe a change ("add reviews with a 1-5 rating"). `POST /v1/vibe` with `{ "parent": "<shareId>", "idea": "<change>" }` rebuilds the app as a new sandbox through the same validated pipeline, keeping existing field keys so saved data still fits. Refine needs `GEMINI_API_KEY` and returns `503` rather than guessing.
- **Durable spec** — a vibe app stores its spec and provenance on the app record, so it survives a claim and keeps powering its build kit and `SKILL.md` long after the share link expires.
- **Measured** — a run ledger (`_m_stash_vibe_runs`, kept 180 days, never storing idea text) tracks each generation's mode, source, model, prompt version, and repairs, plus whether its app was previewed, downloaded, handed to an agent, refined, or claimed. `/admin` shows the 30-day funnel per cohort and the most common repairs, so prompt and model changes are judged on what people keep.

## Build kit: take any app anywhere

Every app card in `/console` has a **Build kit** button (`GET /v1/builder/apps/{id}/starter.zip`, owner only) and a **SKILL.md** button (`/skill.md`). The kit is a folder you can open in any editor or agent:

| File | What it is |
| --- | --- |
| `index.html`, `app.js`, `views.js`, `app.css` | A runnable, no-build UI for the app's data. |
| `mstash.js` | A zero-dependency client for browsers and Node 18+: `createClient({ api, app })` with auth, `me` / `shared` / `public` resources, and atomic `increment`. |
| `mstash.d.ts` | TypeScript types for `mstash.js`. TypeScript picks them up automatically from the same folder. |
| `mstash.json` | The app's data model. Vibe apps use their stored spec; any other app gets one inferred from the record types and field keys it already uses. Record values never leave the server. |
| `.env.example`, `.gitignore` | API base and publishable key for server code. The secret key stays blank: it is only shown when issued, so rotate it in the console to get one. |
| `verify.sh` | An end-to-end check (needs `curl` and `jq`): public data is readable, and a new member can write and read their own records. |
| `SKILL.md`, `AGENTS.md` | Agent rules tailored to this app, for Cursor, Claude Code, or Codex. |

Vibe shares download the same kit from their share link.

## MongoDB-native power, same un-leakable ownership

These capabilities lean on MongoDB engines directly — no extra services — and every one stays bound to the ownership model: the scope filter is the API's identity, never a rule the developer has to remember. They are additive and toggle-gated, so an existing deployment behaves identically until you turn them on. The design is written up in [blog-mongodb.md](blog-mongodb.md), and there is a timed [5-minute demo script](demo.md).

- **Richer reads, still only narrowing scope.** List endpoints accept `?filter=` (a closed allow-list of operators over `data.*`), `?q=` text search, `?sort=`, `?include=`/`?select=` projection, `?count=1`, and keyset `?cursor=` paging. There is no raw query language, and the owner filter is always applied first.
- **Deeper writes, still race-free.** `PUT ?upsert=1` creates-or-replaces atomically, and `PATCH` carries a closed verb set — `increment`, `merge`, `unset`, `toggle`, `addToSet`, `pull`, and a capped `push` — all scoped to `data.*` and compiled server-side, so a caller can never inject an operator or touch a system field.
- **Realtime over Change Streams (`REALTIME`).** `/v1/me/stream` and `/v1/shared/stream` fan one deployment-wide MongoDB Change Stream out over Server-Sent Events — no Redis, no second service. Events are shaped to exactly what the viewer may see; a record that leaves your view arrives as `removed` rather than going stale.
- **Feeds and reactions — a proof point, not a social network.** `GET /v1/public/feed/{type}` is a read-only, cross-user projection of public records whose namespace is public; a reaction is a transactional counter with a unique index making it idempotent. Each user still only ever writes their own records — no follower graph, no cross-user writes, no third scope.
- **Scoped semantic memory (`SEMANTIC`).** `?semantic=` runs Atlas Vector Search with a **mandatory pre-filter that is the API's identity**, so the classic multi-tenant AI bug — leaking another user's vectors — is impossible by construction. Embeddings backfill from the same transactional outbox that powers webhooks.
- **A funnel into Atlas.** Every owned app can download a portable JSONL **export** (your data is always yours) and **graduate to its own Atlas cluster** in place: paste a connection string, which is verified, encrypted at rest with no new key infrastructure, and used to copy your data into your own cluster — same publishable key, same frontend, zero lock-in.

## Tutorials and building in the open

`/tutorials` walks people from zero to shipped: their first app in five minutes, login and private data on any web page, public profiles and counters, a backend with the secret key, and building with an AI agent. Every snippet is stamped with the deployment's own origin and runs as pasted. The tutorials are Markdown files in [tutorials/](tutorials) (frontmatter: `title`, `summary`, `minutes`, `level`, `order`), embedded at build time, so adding one is a docs-only pull request.

The landing page shows live, aggregate numbers from `GET /v1/stats`: **registered stashers** (builders plus the users of live apps), live apps, records stashed (every stored record, from the collection's metadata), and apps vibed in the last 30 days. Sandbox users are excluded from stashers because they expire. The counts refresh at most once a minute, never block on a slow database, and carry no names or data; turn them off with `PUBLIC_STATS=off` or live from `/admin`.

## Try it, run it, keep it

Every m-stash app is either a **sandbox** (no owner, expires, tight limits, carries a one-time claim token) or a **live** app (owned, no expiry, limits set by the owner's plan). A visitor can try the service against a real backend, then keep that exact app — the publishable key never changes, so a downloaded `.zip` or pasted cURL keeps working.

- **Try** — with `TRY_SANDBOX=on`, `POST /v1/try` provisions a blank, expiring sandbox. The `/guide` page and every `/console` app card run the full Register → Log in → Create → View-yours → View-public loop live in the browser.
- **Keep** — a visitor signs in (or, with `BUILDER_SIGNUP=open`, creates a free builder account — email or GitHub/Google) and claims the sandbox with its claim token. Claiming flips the app to live in place and keeps all users and records; a fresh secret key is shown once. The claim token lives on the device that built the sandbox; **Keep on another device** copies a link that carries it in the URL fragment (never sent to a server). After keeping, set your own **Owner login** on the app card — vibe sandboxes start with a generated owner shown only once.
- **Limits** — free-plan builders are capped at `FREE_TIER_MAX_APPS` apps, and each app is bounded by `FREE_TIER_MAX_USERS`, `FREE_TIER_MAX_RECORDS` (per namespace), and `FREE_TIER_MAX_RECORD_BYTES` (a zero value means unlimited). Operator-provisioned builders (via `PLATFORM_TOKEN`) remain unbounded.

> **Note:** verification never gates sign-in. With email configured (see below), every new password account — app user or builder — is mailed a verification link and can reset a forgotten password, but unverified accounts still sign in. The `BUILDER_SIGNUP` flag, the per-IP and daily signup caps, and the free-tier quotas remain the controls on who can open an account.

## Browser origins: open by default, lock down before launch

A new app works from anywhere the moment you create it: localhost, CodePen, a preview deploy, your production domain. Until you list **Allowed browser origins** in the console, the app accepts browser requests from any origin.

That's safe by construction for your users' data: an open app never allows credentialed (cookie) cross-origin requests except from the deployment's own `ALLOWED_ORIGINS`, every call still needs a bearer token, and the server scopes every record to that token's user. What an open app doesn't stop is **another website embedding your app's sign-up and login**, which can be used for look-alike phishing pages or to spend your user and record quotas. So the console shows open apps with a clear badge and a nudge. Before launch, list your domains (one per line, including any localhost port you still use), and the app accepts only those. Sign-in redirects (`redirect_uri`) and email `redirectUrl`s are never opened up; an open app adds only `localhost`, so one-time codes can't be sent to someone else's site.

## Email verification and password reset

Optional and off until you configure a transport. Set `EMAIL_FROM` and `PUBLIC_BASE_URL`, plus either `RESEND_API_KEY` (Resend's HTTP API) or `SMTP_HOST` (any SMTP relay; Resend wins if both are set). Both adapters are Go standard library, with no new dependencies.

- **Never a gate.** Existing users and logins behave exactly as before. `emailVerified` is a signal for your app: it appears on user payloads and `/v1/auth/verify` claims. It never changes how m-stash authenticates. In particular, GitHub/Google sign-in still never adopts an existing password account, verified or not, because whoever registered it may still hold the password; users link providers explicitly after signing in.
- **Links can't be redirected.** Emailed links are built only from `PUBLIC_BASE_URL`, never from the request's `Host` header, which a caller controls. That's why email refuses to boot without it.
- **No account enumeration.** Anonymous request endpoints answer identically whether or not the address has an account, and deliver in the background so response timing doesn't tell either. Each address is capped at 5 links per window on top of the per-IP route limit.
- **No open relay.** Sandboxes are anonymous, so they can't send mail; email works once an app is kept (claimed) or provisioned.
- **Single-use, bound tokens.** Links carry an `ev_` (24 h) or `pr_` (1 h) token stored only as a SHA-256 hash with a TTL index. A token is bound to its app, its purpose, and the address it was sent to; requesting a new link retires the old one.
- **Where links land.** By default, on this deployment's hosted `/verify-email` and `/reset-password` pages, which work for any app. Verification takes an explicit click, so mail scanners that open links can't confirm an address. Pass `redirectUrl` to land on your own page instead; it must be one of the app's allowed origins, and your page posts the `token` query parameter to the matching `…/confirm` endpoint.
- **What a reset does.** It sets the new password, marks the email verified, ends every refresh session, and retires every bearer token issued before it, for members and admins alike.

## Configuration

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGO_URI` | Yes | Replica-set or sharded MongoDB URI. |
| `MONGO_DB` | Yes | Database name. |
| `JWT_SECRET` | Yes | At least 32 characters; signs access and session tokens. |
| `PUBLIC_BASE_URL` | No | Canonical public origin, such as `https://m-stash.example`. Used for OAuth callbacks, shared links, canonical/Open Graph URLs, `robots.txt`, and `sitemap.xml`; the homepage at `/` is canonical for the `/discover` alias. UI pages requested on any other host (such as `*.onrender.com` or `www.`) 301-redirect to it, while API routes are never redirected. Register `{PUBLIC_BASE_URL}/v1/auth/oauth/github/callback` and `…/google/callback` with each provider. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | No | Enables GitHub sign-in. Set both or neither; a half-set pair fails boot. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | No | Enables Google sign-in. Set both or neither; a half-set pair fails boot. |
| `EMAIL_FROM` | With a transport | Sender for verification and reset mail, such as `m-stash <noreply@example.com>`. Required when `RESEND_API_KEY` or `SMTP_HOST` is set, as is `PUBLIC_BASE_URL` (emailed links are never built from the request host). |
| `RESEND_API_KEY` | No | Sends mail through Resend's HTTP API. Takes precedence over SMTP. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | No | Sends mail through an SMTP relay. `SMTP_PORT` defaults to `587`; credentials are optional. |
| `SMTP_TLS` | No | `auto` (default: implicit TLS on port 465, otherwise STARTTLS when offered), `starttls` (require it), `smtps` (implicit TLS), or `none` (local dev relays only). |
| `PLATFORM_TOKEN` | Yes | At least 32 characters; authorizes `POST /v1/apps` to provision applications. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Per app | Supplied in the `POST /v1/apps` body (not as environment variables) to create that app's administrator. |
| `ALLOWED_ORIGINS` | No | Comma-separated first-party browser origins. They restrict deployment-level routes (builder console, admin, platform API) and keep credentialed cookie sessions on apps that list no origins of their own. App routes otherwise follow each app's **Allowed browser origins**; an app with none is open to any website (bearer tokens only). Blank or unset permits all origins for deployment routes and logs a startup note. |
| `METRICS_TOKEN` | No | Enables protected Prometheus metrics when at least 32 characters. |
| `SESSION_COOKIE_SECURE` | No | Set `true` behind HTTPS. |
| `DEMO_DATA` | No | Seeds a storytelling public demo into `/public` on boot. Default `on`; set `off` for a clean deployment. |
| `GEMINI_API_KEY` | No | Adds AI-authored specs to the `/vibe` lab (AI sketches an m-stash backend from an app idea). The lab's recipes and blueprints work without it; the lab is closed only when this is blank **and** `TRY_SANDBOX=off`. |
| `GEMINI_MODEL` | No | Model for the vibe lab. Defaults to `gemini-3.5-flash-lite`. |
| `REALTIME` | No | Serve the `/v1/me/stream` and `/v1/shared/stream` Change Stream SSE endpoints. Defaults to `on`; can be toggled live in `/admin`. With it off, the endpoints return `503` and nothing else changes. |
| `SEMANTIC` | No | Enable `?semantic=` vector search on list endpoints (Atlas Vector Search with a mandatory scope pre-filter). Needs `GEMINI_API_KEY` and an Atlas vector index; defaults to `off` and degrades to a clean `400` when unavailable. Toggleable in `/admin`. |
| `GEMINI_EMBED_MODEL` | No | Embedding model used to backfill record vectors for semantic search. Defaults to `text-embedding-004`. |
| `VIBE_DAILY_LIMIT` | No | Global daily cap on model generations (plus a per-IP limit). Past the cap, or whenever the model fails, the lab answers from built-in blueprints. Defaults to `500`. |
| `VIBE_SHARE_TTL` | No | How long a vibe's share link, live demo, and `.zip` starter stay available before MongoDB expires them. Defaults to `72h`; capped at `120h` (5 days). |
| `PUBLIC_STATS` | No | Publish aggregate build-in-the-open counts at `GET /v1/stats` and on the landing page. Counts only, never names or data. Defaults to `on`; can be toggled live in `/admin`. |
| `VIBE_LEARN` | No | Let claimed vibe apps act as reference designs for similar new ideas. Only their section and field structure is used, never names, ideas, or records. Curated recipes are always used. Defaults to `on`; can be toggled live in `/admin`. |
| `VIBE_MAX_SANDBOXES` | No | Global cap on live sandbox tenants (vibe + try-it). Past it the lab still returns a spec and snippets, just without a live demo. Defaults to `1000`. |
| `TRY_SANDBOX` | No | Set `on` to enable the blank `POST /v1/try` sandbox used by the guide and console, and to unlock the Vibe lab's instant recipes and blueprints (no `GEMINI_API_KEY` needed). Defaults to `off` (endpoint returns 404). |
| `TRY_SANDBOX_TTL` | No | How long a try-it sandbox lives before the sweeper deletes it and its data. Defaults to `24h`; capped at `120h`. |
| `BUILDER_SIGNUP` | No | Set `open` to allow self-serve free-plan builder signup and sandbox claiming. Defaults to `off` (operator-provisioned accounts only). With email configured, new builders are mailed a verification link; verification is never required to sign in. |
| `BUILDER_SIGNUP_DAILY_LIMIT` | No | Global daily cap on self-serve signups (per-IP is additionally limited to 5/hour). Defaults to `100`. |
| `FREE_TIER_MAX_APPS` | No | Apps a free-plan builder may own. Defaults to `3`. A zero value means unlimited. |
| `FREE_TIER_MAX_USERS` | No | User accounts per free-plan app. Defaults to `1000`. A zero value means unlimited. |
| `FREE_TIER_MAX_RECORDS` | No | Records per namespace in a free-plan app. Defaults to `2000`. A zero value means unlimited. |
| `FREE_TIER_MAX_RECORD_BYTES` | No | Max stored bytes per record in a free-plan app. Defaults to `65536`. A zero value means unlimited. |
| `TRUST_PROXY` | No | Set `true` only behind a trusted TLS-terminating proxy. |

The wildcard CORS default is intentionally insecure. Set explicit origins before a production browser client uses cross-origin authentication.

## Local development

MongoDB must be a replica set or sharded cluster because signups and mutations use transactions. The included Compose stack starts a private single-node replica set. Copy the environment template, set a 32-character-or-longer `JWT_SECRET`, then start the stack:

```sh
cp .env.example .env   # then edit JWT_SECRET and PLATFORM_TOKEN
make up                # or: docker compose up --build
```

Open `http://localhost:4000`. For frontend development, run the API on port `4000` and then:

```sh
npm --prefix frontend run dev
```

The production UI is embedded in the Go binary, so the Go build consumes `frontend/dist`. Use `make build`, `make test`, and `make check` rather than raw `go` commands, because they run `make ui-build` first; a bare `go test ./...` fails until the UI is built. Run `make help` to list every target. `/healthz`, `/readyz`, and `/.well-known/m-stash.json` support operations and discovery.

### Tests

| Command | What it covers |
| --- | --- |
| `make test` | Go unit tests: validation, prompts, skills, tutorials, stats cache, token rules, the query/filter allow-list, the `PATCH` verb compiler, the SSE scope filter, tenant-URI encryption, email config validation, the Resend and SMTP adapters (header encoding and injection, STARTTLS enforcement), the token-revocation cache, and open-app CORS (any origin, never credentials). No database needed. |
| `make test-ui` | Frontend unit tests (Vitest): keep links and claim-token handling, console sign-in return, link routing. |
| `make test-integration` | The real HTTP handler against a real MongoDB replica set: builder social sign-in, keeping a sandbox, owner login reset, token revocation, deleted-builder recovery, the vibe ledger and funnel, build-kit privacy, secret-key write-only, public stats, `?upsert=1` and the extended `PATCH` verbs, list query params, the public feed, idempotent reactions, owner-scoped export privacy, and email verification and password reset (non-enumeration, token binding, session revocation, hosted-page origins, Host-header spoofing, sandbox relay, OAuth never adopting a password account), and bearer-token revocation after a reset or user deletion. Starts a throwaway replica set in Docker, or uses `MSTASH_TEST_MONGO_URI`. |

Integration tests skip themselves when `MSTASH_TEST_MONGO_URI` is unset, so `go test ./...` stays offline. CI starts a replica set and runs all three on every push.
