# m-stash — 5-minute VP demo

**The one line:** *m-stash is the safest front door to MongoDB — and a funnel into Atlas.*
A developer (or an AI agent) gets auth + per-user and app-wide data in minutes, ownership is the
**API shape** (not a rule they have to remember), and when an app outgrows the shared cluster it
**graduates to its own Atlas URI in place** — same key, same frontend, zero lock-in.

Every capability below is a MongoDB-native engine — Change Streams, Atlas Vector Search,
transactions/outbox — bound to an ownership model that **cannot** leak across tenants.

---

## Before you start (one-time, ~60s)

1. Deployment is on a MongoDB **replica set** (already required) so Change Streams, transactions,
   and pre-images work.
2. In the **Operator Console → Live controls**, turn on:
   - **Realtime streams** (`REALTIME`)
   - **Semantic search** (`SEMANTIC`) — only if a `GEMINI_API_KEY` and an Atlas Vector index are
     available; otherwise skip beat 4, it degrades to a clean `400`.
3. Have two browser tabs of the same vibe app open (owner in one, a signed-in member in the other),
   plus a terminal with `$API` and `$APP` (publishable `pk_...`) exported.

Nothing here adds a required env var or new infra. With both toggles off, the product is byte-for-byte
what it was — the whole demo is additive.

---

## Beat 1 — "Rich reads, and the scope is the identity" (~45s)

**Do:** show a leaderboard list with real query depth.

```bash
# Filter + sort + projection, all over an allow-list — no raw MQL is ever accepted.
curl -s "$API/v1/me/resources/score?filter=%7B%22data.points%22:%7B%22%24gte%22:50%7D%7D&sort=-data.points&select=data.points&count=1" \
  -H "X-M-Stash-App: $APP" -H "Authorization: Bearer $TOKEN"
```

**Say:** "This is a wildcard-indexed query with filtering, sorting, projection, and keyset paging.
Notice what I *can't* do: there's no raw query language. The server compiles a closed allow-list of
operators over `data.*`. And every read is pre-scoped to the caller's namespace — the ownership
filter is the first thing in the pipeline, not a rule I remembered to add."

---

## Beat 2 — "Live, across tabs, with no Redis" (~75s)

**Do:** In the member tab, the list is `watch()`-ing. In the owner tab (or via the `sk_` key), write a row.

```js
// client.js — the member tab is already running this
const live = mstash.me.liveResources("score")
live.watch({ onCreated: render, onUpdated: render, onRemoved: drop })
```

```bash
# Owner writes one leaderboard row…
curl -s -X POST "$API/v1/shared/resources/score" \
  -H "X-M-Stash-App: $APP" -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slug":"round-7","title":"Round 7","visibility":"public","data":{"points":120}}'
```

**Say:** "Every member tab just updated live. That's a **MongoDB Change Stream** fanned out over
Server-Sent Events — one cursor for the whole deployment, no Redis, no second service, no polling.
And it's scope-shaped: if a record's visibility changes so you can no longer see it, you get a
`removed` event — the stream never leaks a record you shouldn't see."

---

## Beat 3 — "A whole social app, and I wrote zero authorization rules" (~75s)

**Do:** Show the public feed and a one-tap like.

```bash
# A cross-user, read-only feed of public records — anonymous, no auth.
curl -s "$API/v1/public/feed/post" -H "X-M-Stash-App: $APP"

# A signed-in member likes a record. Idempotent: tap it twice, the count stays 1.
curl -s -X POST "$API/v1/shared/resources/track/song/reactions/fire" \
  -H "X-M-Stash-App: $APP" -H "Authorization: Bearer $TOKEN"
```

**Say:** "I just added a public gallery with likes — a whole little social app — and I still never
wrote one authorization rule. Each user only ever writes their *own* records; the feed is a
read-only projection of public records whose namespace is public, and a like is a **transactional
counter** keyed by `(user, resource, kind)` with a unique index making it idempotent. MongoDB does
the fan-in. There's no follower graph, no cross-user writes, and no third scope — the moat is intact."

*(The feed and the like count also ride the Change Stream from beat 2, so they animate live.)*

---

## Beat 4 — "Scoped semantic memory — the multi-tenant AI bug, made impossible" (~60s)

**Do:** Natural-language recall over the same records.

```bash
curl -s "$API/v1/me/resources/note?semantic=how%20did%20we%20handle%20refunds" \
  -H "X-M-Stash-App: $APP" -H "Authorization: Bearer $TOKEN"
```

**Say:** "This is **Atlas Vector Search**. The embeddings are backfilled from the same transactional
outbox that powers webhooks, so there's no new pipeline. Here's the important part: the `$vectorSearch`
stage has a **mandatory pre-filter that is the API's identity** — your namespace, your type. The #1
multi-tenant AI bug is leaking another user's vectors; here it's *impossible*, because the scope isn't
a rule the developer remembered — it's the shape of the endpoint." *(If semantic is off, this returns a
clean `400` — graceful degradation, nothing breaks.)*

---

## Beat 5 — "And when you outgrow us: graduate to Atlas" (~45s)

**Do:** In the console app card, open **Graduate to Atlas**. Click **Export data**, then connect a
BYO Atlas connection string and **Copy data to Atlas**.

```bash
# Your data is always yours — a portable JSONL bundle, one {collection,document} per line.
curl -s "$API/v1/builder/apps/$APP_ID/export" -b "$BUILDER_COOKIES" | head -n 3
```

**Say:** "Two things close the story. One: **export** — your data is always yours, a portable bundle,
no lock-in. Two: **graduate** — paste your own Atlas connection string. We verify it, encrypt it at
rest with no new key infrastructure, and copy your app's data into *your* cluster, upserting by `_id`
so it's safe to re-run. Same publishable key, same frontend, zero rewrite. **m-stash adoption becomes
Atlas adoption.**"

---

## The 15-second close

"So: the safest front door to MongoDB for every AI-built app — Change Streams, Vector Search, and
transactions, all wrapped in an ownership model that can't leak — and a funnel that turns those apps
into Atlas clusters. Everything you saw is additive and toggle-gated; with the flags off it's the same
product it was yesterday. `make test` and `make test-integration` are green."

---

### Appendix — proof it's safe

- **Additive only:** new routes, new optional query params (old calls unchanged), new fields with `omitempty`.
- **Toggle-gated:** realtime and semantic default off (or degrade to a clean error); the live request path is untouched.
- **No new required env/infra:** replica set was already required; Gemini/Atlas features no-op without their key/index.
- **Moat preserved:** every read/write stays inside the scope filter and the closed allow-lists — no raw MQL, no cross-user writes, no third scope.
- **Tested:** unit tests for the query allow-list, PATCH verb compiler, SSE scope filter, and tenant-URI crypto; integration tests for upsert, extended PATCH, feed/reaction idempotency, and export privacy.
