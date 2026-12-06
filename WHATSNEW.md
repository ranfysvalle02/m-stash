# What's New

Human-readable highlights of each m-stash release, newest first. For the full,
authoritative notes and downloadable artifacts, see the
[GitHub Releases](https://github.com/ranfysvalle02/m-stash/releases) page. Every
release is also published as a multi-arch Docker image on the tag.

Versions follow semver: a **minor** bump adds capability (always additive and,
where it touches runtime behavior, gated behind a default-safe toggle); a
**patch** is a fix or polish.

---

## [v1.46.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.46.0) — Instant token revocation and open-by-default apps · 2026-12-06

Two changes that make m-stash both safer and faster to start with.

- **Resets and deletions retire every token.** A password reset, or deleting
  a user from **Inspect data**, now retires every bearer token issued before
  it, for ordinary members as well as admins, builders, and operators.
  Previously member tokens stayed valid for up to seven days. Privileged tokens
  are still checked against the database on every request. Member checks go
  through a short per-server cache, so they cost no extra database read on the
  hot path: the server that handles the change cuts tokens off immediately, and
  other replicas within 30 seconds. If the database is unreachable and nothing
  is cached, the token is refused rather than trusted.
- **New apps work from anywhere.** An app with no **Allowed browser origins**
  now accepts browser requests from any website, even on deployments that set
  `ALLOWED_ORIGINS`, so localhost, CodePen, and preview deploys work the moment
  the app exists. Open apps never allow credentialed (cookie) cross-origin
  requests from other sites (the deployment's own `ALLOWED_ORIGINS` keep their
  cookie sessions), every call still needs a bearer token, and the server still scopes
  every record to that token's user. Sign-in redirects and email `redirectUrl`s
  are not opened up: an open app adds only `localhost`, so one-time codes and
  reset tokens can't be sent to another site.
- **Lock down before launch, with a clear nudge.** The console marks each app
  **Open to any website** (and explains the risk: other sites could embed your
  sign-up or spend your quota) or **Locked to N sites**. The setup checklist,
  embed guide, `.env` template, build kit, SKILL.md, `llms.txt`, README, and
  tutorials all point builders to list their domains before launch.

**Upgrade notes:** `ALLOWED_ORIGINS` now restricts deployment-level routes
(builder console, admin, platform API) and keeps credentialed cookie sessions
for those first-party origins; it no longer restricts apps. On deployments
that set it, apps with no origins of their own become reachable from any
website with bearer tokens. Review
your apps in the console and add origins to any that should stay restricted.
Member bearer tokens issued before a past reset or for since-deleted users stop
working after upgrading.

---

## [v1.45.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.45.0) — Email verification and password reset · 2026-12-05

The biggest production gap in m-stash auth, closed without touching a single
existing user. Email is opt-in: until you set `EMAIL_FROM`, `PUBLIC_BASE_URL`,
and a transport, the new request endpoints return `503` and everything behaves
exactly as before.

- **Forgot password, for real**: `POST /v1/auth/password-reset/request` mails a
  single-use `pr_` link (1 hour); `…/confirm` sets the new password, marks the
  email verified, ends every refresh session, and retires privileged bearer
  tokens issued before it. Builders get the same flow under
  `/v1/builder/auth/password-reset/*`, wired into `/console`.
- **Email verification that never locks anyone out**: new password signups
  (app users and builders) are mailed an `ev_` link (24 hours). Verification is
  a *signal*, not a gate — unverified accounts keep signing in. It surfaces as
  `user.emailVerified` and `claims.emailVerified` on `GET /v1/auth/verify`, with
  resend controls in account settings and the console. OAuth sign-ups are
  verified by their provider.
- **No account enumeration**: anonymous request endpoints answer byte-for-byte
  identically whether or not the account exists — even during a provider outage
  — and deliver in the background so timing doesn't leak it either. Each address
  is capped at 5 links per window on top of the per-IP route limit.
- **Links that can't be hijacked**: emailed links are built only from
  `PUBLIC_BASE_URL`, never the request's `Host` header, so a spoofed host can't
  mail your users a genuine-looking link to an attacker's server. Custom
  `redirectUrl`s must be one of the app's allowed origins.
- **Tokens done properly**: 256-bit, stored only as SHA-256 hashes with a TTL
  index, redeemed atomically, single use, and bound to the app, the purpose, and
  the address they were sent to. Requesting a new link retires the old one.
- **Hosted pages that work for every app**: `/verify-email`, `/forgot-password`,
  and `/reset-password` handle links for any app on the deployment (even apps
  that restrict browser origins), scrub the token from the address bar, and send
  third-party users back to their own app. Verification takes an explicit click,
  so mail scanners that open links can't confirm an address.
- **Abuse-resistant by default**: sandboxes are anonymous, so they can't send
  mail at all — email works once an app is kept or provisioned. Social login
  still never adopts an existing password account, verified or not, which closes
  the "pre-hijacked account" trick (verification proves who reads the inbox, not
  who chose the password).
- **Two transports, zero new dependencies**: Resend's HTTP API
  (`RESEND_API_KEY`) or any SMTP relay (`SMTP_HOST`, `SMTP_TLS` =
  `auto`/`starttls`/`smtps`/`none`), both on the Go standard library, with
  RFC 2047 headers, a `Message-ID`, and header-injection guards. Queued mail
  drains on graceful shutdown.
- **Client and docs**: `mstash.js` / `window.mStash` gain
  `requestEmailVerification`, `confirmEmailVerification`,
  `requestPasswordReset`, and `confirmPasswordReset` (typed in `mstash.d.ts`);
  the service manifest advertises `capabilities.email`; README, integration
  guide, `llms.txt`, SKILL.md, Compose, Render, and Kubernetes manifests are
  updated, and `/admin` shows the transport in its posture panel.

**Upgrade notes:** no action required — with no email variables set, nothing
changes. To enable, set `EMAIL_FROM`, `PUBLIC_BASE_URL`, and `RESEND_API_KEY` or
`SMTP_HOST` (optionally `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_TLS`); an
incomplete transport fails boot with a clear error. Existing users start
unverified and are never blocked; they can verify from account settings or by
completing a password reset. Usernames `verify-email`, `forgot-password`, and
`reset-password` are now reserved for new signups (existing namespaces are
unaffected). Ordinary member bearer tokens are stateless, so a reset ends
sessions but not tokens already issued to members; those still expire after
seven days.

---

## [v1.44.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.44.0) — Realtime, feeds, semantic search, and graduating to Atlas · 2026-12-02

MongoDB-native power, bound to the same un-leakable ownership model. Everything
here is additive and runtime-toggled, so an existing deployment behaves
identically until you turn it on. There is a timed [5-minute demo script](demo.md).

- **Realtime over Change Streams** (`REALTIME`, default on): `GET /v1/me/stream`
  and `GET /v1/shared/stream` fan one deployment-wide MongoDB Change Stream out
  over Server-Sent Events — no Redis, no extra service. Events are scope-shaped;
  a record that leaves your view arrives as `removed`. The client's `watch()`
  helper streams with `fetch`, so the token rides in a header, not the URL.
- **Richer reads, still only narrowing scope**: list endpoints gain `?filter=`
  (a closed allow-list of operators over `data.*`), `?sort=`, `?include=` /
  `?select=` projection, `?count=1`, and keyset `?cursor=` paging, plus a
  compound wildcard index and a tenant-prefixed text index.
- **Deeper writes, still race-free**: `PUT ?upsert=1` create-or-replace, and a
  closed `PATCH` verb set — `increment`, `merge`, `unset`, `toggle`, `addToSet`,
  `pull`, and a capped `push` — all `data.*`-scoped and compiled server-side.
- **Feeds and reactions — a proof point, not a social network**: read-only
  `GET /v1/public/feed/{type}` across users, and idempotent reactions backed by a
  unique index and a transactional counter. No follower graph, no cross-user
  writes, no third scope.
- **Scoped semantic memory** (`SEMANTIC`, default off): `?semantic=` runs Atlas
  Vector Search with a mandatory pre-filter that *is* the API's identity, so
  leaking another tenant's vectors is impossible by construction. Embeddings
  backfill from the transactional outbox; degrades to a clean `400` when
  unavailable.
- **A funnel into Atlas**: owner-scoped JSONL **export** (your data is always
  yours) and **graduate to Atlas** — connect a BYO connection string that is
  verified, encrypted at rest (keyed off `JWT_SECRET`, no new key infra), and
  used to copy your data into your own cluster. Same publishable key, same
  frontend, zero lock-in. New **Graduate to Atlas** console panel and operator
  toggles.
- **Docs & tests**: capabilities advertised in the service manifest, `llms.txt`,
  and the SKILL.md generators; README and `.env.example` updated; new unit tests
  (query allow-list, PATCH verb compiler, SSE scope filter, tenant-URI crypto)
  and integration tests (upsert, extended PATCH, list params, feed, reaction
  idempotency, export privacy).

**Upgrade notes:** new optional env vars `REALTIME` (default `on`), `SEMANTIC`
(default `off`), and `GEMINI_EMBED_MODEL` (default `text-embedding-004`), all
live-toggleable in `/admin`. Realtime uses Change Stream pre-images (enabled
best-effort at boot) for delete events; semantic search needs a `GEMINI_API_KEY`
and an Atlas vector index and otherwise no-ops.

---

## [v1.43.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.43.0) — One-line onboarding for HTML, TypeScript, React, and Vue · 2026-11-30

- Upgrade `window.mStash` (`/mstash-embed.js`) to the full client
  (`me`/`shared`/`public`, `increment`, `list`/`remove`), with opt-in
  `data-persist="session"|"local"`, `?app=` support, and a missing-key fix-it hint.
- Add `subscribe(listener)` and SSR-safe `persist` to `createClient` (`/mstash.js`)
  and `/mstash.d.ts` so React (`useSyncExternalStore`) and Vue (`ref` +
  `onUnmounted`) stay reactive with zero dependencies.
- Add TypeScript, React, and Vue tabs to the embed quickstart alongside
  `demo.html`, CodePen, downloadable `integration.md`, and copyable `<script>` tags.
- Improve browser error diagnostics with `MStashError` `status: 0` on
  network/CORS failures and readable `403` origin messages.

## [v1.42.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.42.0) — Standalone browser embed · 2026-11-26

- Add a standalone browser script that initializes a client from data attributes.
- Reuse the existing bearer-token client for personal resources and read-only
  shared resources.
- Document cross-origin setup, browser security, and create-versus-update behavior.

## [v1.41.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.41.0) — Smoother app integrations · 2026-11-25

- Fix browser preflights for app-key headers while enforcing each app's origin
  policy on actual requests. Sandbox origins stay open; configure exact localhost
  origins for live apps.
- Return the verified `appId` in token verification and distinguish signup email
  and username conflicts with stable codes.
- Document backend verification, signup rules, record replacement, CORS
  troubleshooting, session limitations, and test-user cleanup.

## [v1.40.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.40.0) — Typed client · 2026-11-24

- Add TypeScript declarations for the `mstash.js` client at `/mstash.d.ts`, with
  generics that type each app's record `data` (`stash.me.get<Note>("notes", "first")`).
- Include `mstash.d.ts` in every build kit; TypeScript picks it up automatically
  next to `mstash.js`.
- Advertise the types from `/mstash.js` (`X-TypeScript-Types`, `@ts-self-types`)
  and the service manifest for Deno and URL imports.

## [v1.39.x](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.39.0) — Keep your apps, build with confidence · 2026-11-24

- Improved sandbox claiming and cross-device keep links, with clearer account and
  ownership flows.
- Builder console sign-in with GitHub and Google when configured, plus
  owner-login management; credential resets invalidate older privileged sessions.
- Added browser-unit and MongoDB integration tests and CI checks for the claim
  and login flows; refreshed frontend dependencies.
- `v1.39.1` hardened app provisioning under slow credential hashing.

## [v1.38.0](https://github.com/ranfysvalle02/m-stash/releases/tag/v1.38.0) — Tutorials, build kits, and building in the open · 2026-11-24

- **Tutorials** at `/tutorials`: five step-by-step guides, each snippet stamped
  with the deployment's origin and runnable as pasted; raw Markdown at
  `/v1/tutorials/{slug}.md`.
- **Build kit for every app** (not just vibe apps): a runnable UI, a zero-dependency
  `mstash.js` client, `.env.example`, `verify.sh`, and agent rules — with the data
  model inferred from record shapes (never values) when there's no stored spec.
- **Building in the open**: `GET /v1/stats` publishes aggregate counts on the
  landing page (`PUBLIC_STATS`, default on).
- **Vibe lab flywheel**: self-repair, reference designs from claimed-app structure
  (`VIBE_LEARN`), refine-in-place, durable specs, and a privacy-safe run ledger.
- **Agent skill v2** and secret-key `PATCH` (write-only atomic counters).

---

## Earlier releases

Condensed highlights; see each tag on the
[Releases](https://github.com/ranfysvalle02/m-stash/releases) page for full notes.

- **v1.37.0** — m-stash.com: canonical domain + share previews
- **v1.36.1** — Connected accounts + OAuth deploy fix
- **v1.36.0** — Pluggable OAuth2 + PKCE (GitHub & Google)
- **v1.35.1** — Native multi-arch Docker build
- **v1.35.0** — Plug-and-play Agent Skills & Vibe polish
- **v1.34.0** — Masterclass UX: one-click try, ownership proof, AI handoff, live data inspector
- **v1.33.0** — Try it, run it, keep it
- **v1.32.0** — Spec-driven Vibe sandbox & live previews (plus `v1.32.1`/`v1.32.2` polish)
- **v1.31.0** — Native live sandbox, no more iframe (plus `v1.31.1`/`v1.31.2` polish)
- **v1.30.0** — Sandbox-first Vibe lab (plus `v1.30.1`/`v1.30.2` polish)
- **v1.29.0** — Safe vibes: 5-day shares + prompt-injection defense
- **v1.28.0** — Share it, run it, ship it
- **v1.27.0** — The vibe lab never goes dark (built-in blueprints fallback)
- **v1.26.x** — The backend AI agents already know; Gemini model + security patches (GO-2026-6865, GO-2026-6859)
- **v1.25.0** — The vibe lab
- **v1.24.0** — The demo is the pitch
- **v1.23.0** — Security patch + vulnerability gate
- **v1.22.0 – v1.16.0** — Pitch, brand ("the 'stache"), and demo storytelling
- **v1.15.0** — Templates, usage, disable
- **v1.14.0** — Rotate secrets & edit origins
- **v1.13.0** — Builder control plane
- **v1.12.0 – v1.10.0** — Faster prompt-to-product; AI app-builder focus; access-aware examples
- **v1.9.0** — Onboarding that teaches by doing
- **v1.8.0** — Zero-config onboarding
- **v0.10.1** — Security & transport hardening (backport)

For anything older, browse the full
[release history](https://github.com/ranfysvalle02/m-stash/releases).
