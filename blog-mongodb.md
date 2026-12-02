# The Magic Is Just MongoDB

*How m-stash turns one replica set into realtime, vector search, an outbox, and an Atlas funnel — without ever letting a tenant leak.*

---

Every backend hits the same Thursday standup.

Sign-up works. Private per-user data works. Then the roadmap arrives, one reasonable request at a time:

> "Can the UI update live?"
> "Can we search by meaning, not just keywords?"
> "Can we fan writes out to webhooks reliably?"
> "Can the big customers run on their own cluster?"

The industry's reflex answer is to go shopping. Realtime? Add Redis and a socket server. Semantic search? Stand up a vector database and a sync job. Reliable fan-out? Bolt on a queue. A dedicated cluster per customer? Build a migration pipeline and a data-plane router.

Four new moving parts, four new failure domains, four new places a multi-tenant app can leak one user's data into another's.

When we built these capabilities into [**m-stash**](https://github.com/ranfysvalle02/m-stash), we started from a different premise:

> **The database you already require is the framework. Use the engines, not the add-ons.**

m-stash mandates exactly one piece of infrastructure — a MongoDB **replica set** (or sharded cluster). That single requirement, it turns out, already contains realtime, ACID transactions, a durable outbox, full-text and vector search, TTL lifecycles, and a clean path onto a customer's own Atlas. The "magic" is that there is no magic. It's just MongoDB, used deliberately.

And all of it hangs off one invariant.

---

## The Invariant: Ownership Is a *Query*, Not a Rule

In most backends, "a user can only see their own records" is a rule — an `if` in a handler, a policy in a rules file, a `WHERE user_id = ?` a developer has to remember on every single query. Every forgotten clause is a breach.

m-stash makes the insecure version **inexpressible**. Ownership isn't a rule applied to a query; it *is* the query. Every read and write starts from a scope filter built from the authenticated identity — `appId`, the resolved namespace, and the visibility the caller is allowed to see — and anything a caller adds can only ever *narrow* it:

```go
func mergeResourceFilter(base, extra bson.M) bson.M {
    if len(extra) == 0 {
        return base
    }
    return bson.M{"$and": bson.A{base, extra}}
}
```

`base` is the identity. `extra` is whatever the request asked for. They are joined with `$and`, never replaced, so a user filter can shrink the result set but can never escape the tenant scope. And the physical storage layout mirrors that invariant: every index on `_m_stash_resources` leads with the tenant equality prefix `(namespaceId, type, ...)` — including a MongoDB 7.0+ compound wildcard index `{namespaceId: 1, type: 1, "data.$**": 1}` and a compound `$text` index `{namespaceId: 1, type: 1, title: "text", summary: "text", content: "text"}` — so ad-hoc queries seek straight into one tenant's slice of the B-tree instead of scanning neighbors.

Hold onto that sentence — *the scope filter is the identity* — because every MongoDB engine below plugs into the **same** filter. Realtime, search, feeds, and vectors don't each re-implement "who can see this." They inherit it.

---

## Act I — One Replica Set, Every Engine

m-stash refuses to boot against a standalone `mongod`:

```go
func verifyTransactionSupport(ctx context.Context, client *mongo.Client) error {
    // hello.setName (replica set) or msg == "isdbgrid" (mongos) must be present
}
```

That looks like a transactions check, and it is — signups write a user, personal namespace, and owner membership in one ACID transaction. But requiring an oplog on day one quietly licensed every feature in this post: **Change Streams** read from that oplog, **pre-images** reconstruct deleted documents from `config.system.preimages`, and Atlas **Search / Vector Search** replicate off those same change events. Zero new infrastructure had to enter the deployment diagram; the engines were already sitting inside the database we required at `v0.1`.

---

## Act II — The Transactional Outbox: One Write, Two Very Different Readers

Before realtime or vector search, m-stash needed mutations to be *facts* downstream work can trust. The pattern is the transactional outbox, and it's eleven lines of intent:

```go
result, err := session.WithTransaction(ctx, func(txCtx context.Context) (any, error) {
    outcome, err := mutate(txCtx)          // the actual create / update / patch / delete
    if err != nil { return nil, err }
    if outcome.Event == nil { return outcome.Result, nil }
    event := newOutboxEvent(/* ... */ outcome.Event)   // m-stash.<collection>.<action>.v1
    if _, err := app.database.Collection(outboxCollectionName).InsertOne(txCtx, event); err != nil {
        return nil, fmt.Errorf("write outbox event: %w", err)
    }
    return outcome.Result, nil
}, options.Transaction().SetWriteConcern(writeconcern.Majority()))
```

The record mutation and its event commit together or not at all, at `majority` write concern. There is no window where a webhook fires for a write that rolled back, or a write lands with no event. One collection, `_m_stash_outbox`, becomes the deployment's durable, ordered log of everything that happened.

Here is where the design pays compound interest: **one outbox feeds two completely different consumption models without either worker knowing the other exists.**

1. **Webhooks (`webhookWorker`) — a competing-consumer state machine.** Delivery workers claim due rows atomically via `FindOneAndUpdate` (`delivery.state: "sending"`, advancing `delivery.availableAt` by a lease TTL so a crashed worker's claim automatically returns to the pool). Only when an event transitions to `delivered` does it receive a `delivery.expiresAt` timestamp — which a `0`-second TTL index uses to reap delivered rows after 7 days (`outboxDeliveredTTL`) while guaranteeing that `pending`, `retry`, and `dead` events *never* auto-expire.
2. **Embeddings (`embeddingWorker`) — a read-only log tailer.** It never mutates `_m_stash_outbox` at all. It scans `{ "resource.collection": "_m_stash_resources", "_id": { "$gt": lastId } }` in ascending ObjectID order and checkpoints `lastId` in `_m_stash_embed_state` only past events whose records embedded cleanly — zero lock contention with webhook claims, and automatic retry on transient model errors.

Add a third async projection tomorrow and you write zero new write-path code. The mutation handler still doesn't know vector search exists.

---

## Act III — Change Streams Become Realtime, Already Scoped

With a replica set, realtime isn't a new service — it's a cursor. m-stash opens **one** deployment-wide Change Stream on `_m_stash_resources` and fans each event out in memory to open Server-Sent Events connections. No Redis pub/sub, no socket broker, no second binary.

![m-stash Realtime Fan-Out — One MongoDB Change Stream, Scope-Shaped Per Viewer](https://raw.githubusercontent.com/ranfysvalle02/m-stash/main/docs/blog-mongodb-realtime.png)

Five details carry the whole design:

- **Idle-zero.** The consumer loops on `stream.TryNext` with `SetMaxAwaitTime(1s)` instead of a blocking `Next`. When `REALTIME` is toggled off or the last browser tab disconnects (`subscriberCount() == 0`), the hub closes the cursor and holds zero database resources.
- **Deletes don't leak.** A delete oplog entry has no post-image, so the stream opens with `FullDocument: UpdateLookup` and `FullDocumentBeforeChange: WhenAvailable` (with `changeStreamPreAndPostImages` enabled best-effort at boot via `collMod`). If pre-images aren't available on the server, delete events are *dropped* rather than emitting an unscoped document ID.
- **Sub-second webhook wakeups for free.** Every change-stream tick calls `webhooks.TriggerDrain()`, turning webhook delivery from a periodic poll into an immediate push without coupling outbound HTTP to the write transaction.
- **Tokens stay out of URLs.** Browser `EventSource` cannot set custom headers, which tempts teams into `?token=eyJ...` query strings that leak into proxy logs and browser history. Our client's `watch()` streams SSE over `fetch` + `ReadableStream` so `Authorization: Bearer` and `X-M-Stash-App` stay strictly in headers, while the server clears its 30-second `WriteTimeout` per stream via `http.NewResponseController` and sends `: ping` heartbeats every 25 seconds.
- **Scope-shaped per viewer.** Each subscriber registers an `accept(event)` closure that reuses the exact visibility rules of the REST API. A privileged writer sees everything in the shared namespace; an ordinary signed-in viewer sees only `authenticated` and `public` records, and an update that flips a record to `private` is **rewritten into a `removed` event** so their UI evicts it immediately instead of holding stale data:

```go
func shapeSharedStreamEvent(event realtimeEvent, namespaceID bson.ObjectID, canSeeAll bool) (realtimeEvent, bool) {
    if event.NamespaceID != namespaceID { return realtimeEvent{}, false }
    if canSeeAll { return event, true }
    if event.Visibility == authenticatedVisibility || event.Visibility == publicVisibility { return event, true }
    if event.Kind == "removed" { return realtimeEvent{}, false }
    hidden := event; hidden.Kind = "removed"; return hidden, true // left my view → tell the client to drop it
}
```

The realtime layer did not invent a second authorization model. It is the ownership invariant, streamed.

---

## Act IV — Atlas Vector Search, Where the Pre-Filter *Is* the Identity

Semantic search is where multi-tenant AI apps most often bleed. The classic production incident is an approximate nearest-neighbor (ANN) query that scores vectors across the whole collection and relies on application code — or a forgotten downstream filter — to strip out other users' documents.

m-stash makes cross-tenant recall unreachable by construction. The caller's scope isn't checked after similarity search; it is the **mandatory `filter` argument inside the `$vectorSearch` stage itself**, built from the exact same `(namespaceId, type, visibility)` identity as every REST list call:

```go
vectorFilter := bson.M{"namespaceId": namespace.ID, "type": typeName}
if len(visibilityFilter) > 0 {
    vectorFilter["visibility"] = visibilityFilter
}
pipeline := mongo.Pipeline{
    bson.D{{Key: "$vectorSearch", Value: bson.D{
        {Key: "index", Value: resourceVectorIndexName},
        {Key: "path", Value: "embedding"},
        {Key: "queryVector", Value: vector},
        {Key: "numCandidates", Value: int64(limit*10 + 100)},
        {Key: "limit", Value: int64(limit)},
        {Key: "filter", Value: vectorFilter},   // ← the API's identity, enforced inside the vector index
    }}},
    // optional post-$match for caller ?filter= on data.*, then $project + vectorSearchScore
}
```

Atlas evaluates `filter` *during* HNSW index traversal, confining candidate selection to that namespace and type before a single cosine score is returned to the pipeline. There is no `?semantic=` query a caller can craft that reaches a vector the REST endpoint would have hidden.

---

## Act V — A Social App, and Nobody Wrote an Authorization Rule

The crowd-pleaser demo is a public gallery with likes. In most stacks that means a feed service, a follower graph, and a cross-user write table — three new surfaces, three new ways to leak. m-stash adds the *experience* without adding a third scope.

A **feed** is not a new kind of write; it's a read-only aggregation over personal records that are already `public` inside namespaces whose owners opted into `isPublic`. Stamping a denormalized `namespacePublic` flag onto each personal record (and flipping it inside the same transaction whenever a user toggles `PUT /v1/me/namespace`) lets the feed hit one compound index before `$lookup` ever touches `namespaces`:

```text
$match { appId, type, visibility: "public", namespacePublic: true }   ← covered by compound index
  → $sort { createdAt: -1, _id: -1 }                                  ← keyset-paginated, no skip()
  → $limit (limit + 1)
  → $lookup author from _m_stash_namespaces                           ← runs at most limit+1 times
```

A **reaction** (`POST|DELETE /v1/shared/resources/{type}/{slug}/reactions/{kind}`) is a transactional counter, not a social graph. A unique index on `(appId, resourceId, userId, kind)` makes "one reaction per user per kind" a database invariant, and the counter at `data.reactions.<kind>` is updated with `$inc` inside the *same* transaction that inserts or removes the reaction row. Every user still writes only their own records; MongoDB does the fan-in. No follower graph, no arbitrary cross-user writes, no third scope.

---

## Honest Ceilings: Where One Replica Set Bends

A single MongoDB replica set + a stateless Go binary takes you surprisingly far, and pretending it has infinite headroom would undermine the whole point of engineering honesty. Here is exactly where this model bends — and what breaks first when you push it:

1. **Oplog window, `UpdateLookup` point reads, and pre-image churn.** Opening the Change Stream with `FullDocument: UpdateLookup` costs an extra point read against `_m_stash_resources` on every partial `PATCH`, and enabling `changeStreamPreAndPostImages` writes prior document versions into `config.system.preimages`, amplifying disk I/O on update- and delete-heavy workloads. We also deliberately persist no Change Stream resume token: SSE is treated as a live invalidation/delta channel, and clients recover ground truth via a normal keyset list query on reconnect. That means an undersized oplog that rolls over during a spike won't wedge the server on `ChangeStreamHistoryLost`, at the cost of requiring reconnecting clients to resync state.
2. **Single-process SSE vs. horizontal *N*-pod fan-out.** One Go process comfortably holds tens of thousands of idle SSE connections: each subscriber is a lightweight goroutine plus a bounded 64-event channel (`realtimeSubscriberBuffer`) that drops events for a stalled mobile tab rather than back-pressuring the shared Change Stream cursor. Scale horizontally to *N* API replicas behind a load balancer, however, and *every* replica opens its own deployment-wide Change Stream cursor and filters the full cluster write stream in memory just to serve the `1/N` sockets local to that pod — `O(N × write rate)` oplog fan-out. Past a handful of API nodes, you either partition `$match` by `appId` range or split out a dedicated stream tier.
3. **Outbox head-of-line lock contention and the 7-day replay horizon.** `webhookWorker` coordinates cleanly across multiple pods via `FindOneAndUpdate` leases on `{delivery.state, delivery.availableAt, _id}` up through hundreds of events per second; into the thousands per second, single-document locking at the head of that index becomes a hot spot unless sharded by `appId`. Meanwhile, `embeddingWorker` tracks a single global `_id` checkpoint in `_m_stash_embed_state`: zero contention with webhooks, but single-worker by design, and bounded by `outboxDeliveredTTL` (7 days). If `SEMANTIC` stays paused or your embedding API is down for more than a week, the TTL index reaps delivered outbox rows before the high-water mark reaches them, requiring a collection sweep over `embeddedAt` to catch up.
4. **Logical isolation is not physical noisy-neighbor isolation.** Prefixing every B-tree, wildcard, text, and vector filter with `namespaceId` or `appId` guarantees *correctness* and index locality — not dedicated RAM or IOPS. A breakout app on a shared cluster still competes for the same WiredTiger cache and HNSW graph memory as everyone else.

And ceiling #4 isn't a flaw to paper over. It's the exact reason Act VI exists.

---

## Act VI — The Funnel: Graduate to Your Own Atlas

When a tenant outgrows shared physics, the escape hatch shouldn't be rewriting their app onto a different backend. In m-stash, an app **graduates to its own Atlas cluster** — same publishable key, same frontend, zero lock-in.

Two engineering headaches usually turn "bring your own database" into a quarter-long project. Both dissolve cleanly:

- **Securing the URI without new KMS infrastructure.** A customer's `mongodb+srv://` URI is a crown-jewel credential. Rather than requiring Vault or a second secret env var, m-stash derives a 256-bit AES key from the deployment's existing `JWT_SECRET`, domain-separated so key material is never shared with HMAC token signing:

  ```go
  func (app *application) tenantEncryptionKey() [32]byte {
      return sha256.Sum256([]byte(app.config.JWTSecret + "|m-stash-tenant-uri-v1"))
  }
  ```

  On `PUT /v1/builder/apps/{id}/mongo`, the server dials a throwaway client with an 8-second timeout and pings the cluster *before* persisting anything, seals the URI with AES-256-GCM and a fresh cryptographic nonce, and never echoes the plaintext back — the console only ever receives the parsed hostname and `verifiedAt` timestamp.

- **Moving data without lock-in.** `GET /v1/builder/apps/{id}/export` streams the app's owned collections (`namespaces`, `resources`, `memberships`, `reactions` — never password hashes, webhook signing secrets, or internal outbox rows) as canonical MongoDB Extended JSON (`application/x-ndjson`). And `POST /v1/builder/apps/{id}/mongo/migrate` reuses a per-tenant pooled `tenantClientCache` to copy documents via `ReplaceOne(..., upsert=true)` keyed on `_id` (bounded at 100,000 docs per run), making migration idempotent and safe to re-run while cutting over.

The strategic shape is simple: m-stash is the safest, fastest front door to MongoDB for AI-built apps — and when one of those apps takes off, the door opens straight onto the owner's own Atlas cluster. **Adoption of the front door becomes adoption of the database.**

---

## Epilogue: The Architecture That Stays Boring

Everything above is additive and toggle-gated. Turn `REALTIME` and `SEMANTIC` off and m-stash serves byte-for-byte what it did before; the stream endpoints return `503`, `?semantic=` returns `400`, and nothing else changes. No feature added a required environment variable or a new piece of infrastructure, because the replica set was always there and the outbox, change stream, and search indexes all ride on it.

The through-line is the same one that governs authentication in [The Three-Method Wall (our OAuth2 + PKCE write-up)](https://github.com/ranfysvalle02/m-stash/blob/main/blog-auth.md): pick the one invariant worth defending — here, *the scope filter is the identity* — and force every new capability to inherit it rather than re-invent it. Realtime inherits it. Vector search inherits it. The public feed inherits it. That's why four capabilities that usually mean four new services and four new leak surfaces are, in m-stash, one Change Stream, one aggregation, one vector filter, and one AES-GCM-sealed URI — all narrowing the same `base`.

Want to run every beat end-to-end against a live server? Follow the [5-minute demo script](https://github.com/ranfysvalle02/m-stash/blob/main/demo.md).

---

## Appendix: Five MongoDB Traps Worth Calling Out

The main narrative covers the architecture on the happy path. These five are the sharp edges underneath — the subtle MongoDB and Go driver behaviors that bite in production. Each is formatted as **The Trap → The Aha → The Enforcement**.

---

### 1. A Raw Query Language Is an Injection Surface

- **The Trap:** Exposing `?filter=` as JSON and unmarshaling it straight into `collection.Find`. Within an hour, someone sends `{"$where": "sleep(10000)"}`, probes fields outside `data.*`, or smuggles an operator object into an array update.
- **The Aha:** "Let the client filter and patch" and "let the client author raw MQL" are completely different trust decisions. You get 95% of the power with 0% of the injection surface if the server compiles a closed grammar.
- **The Enforcement:** `compileResourceFilter` accepts only an allow-listed AST of comparison and logical operators (`$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$exists`, `$and`, `$or`) over `data.*` paths and RFC3339 timestamps, then `$and`-merges the result onto `base`. Likewise, `PATCH` compiles a closed 7-verb union (`increment`, `merge`, `unset`, `toggle`, `addToSet`, `pull`, and `push` capped by `$slice <= 1000`) where array operands must be JSON scalars — so a `$pull` value can never smuggle a query predicate document.

---

### 2. A Duplicate-Key Write Aborts the Surrounding Transaction

- **The Trap:** Making reactions idempotent by inserting into `_m_stash_reactions` (backed by a unique index on `{appId, resourceId, userId, kind}`), catching `mongo.IsDuplicateKeyError(err)` *inside* `session.WithTransaction`, and returning a `200` no-op. In MongoDB, a duplicate-key error on `InsertOne` marks the server-side transaction aborted — so even though your Go closure swallowed `err`, `CommitTransaction` fails and the user gets `500` on their second tap.
- **The Aha:** Inside a multi-document transaction, you cannot "catch and continue" past a server write error. You have to prevent the conflicting write on the happy path and reserve the unique index for true races.
- **The Enforcement:** Inside the transaction, `handleSharedReaction` checks `CountDocuments` for the `(appId, resourceId, userId, kind)` tuple first and returns the existing record untouched when `existing > 0`. Only when absent does it `InsertOne` and `$inc` the counter; if two requests from the same user race to the microsecond, the unique index aborts the loser so the counter can never double-increment.

---

### 3. Nested Sub-Documents Inside `bson.M` Decode as `bson.D`

- **The Trap:** Updating `data.reactions.fire` via `FindOneAndUpdate(..., SetReturnDocument(After))` into a `Resource` whose `Data` field is `bson.M`, then reading `resource.Data["reactions"].(bson.M)["fire"]`. In `mongo-driver/v2`, top-level `Data` decodes into `bson.M`, *but nested documents inside an untyped `any` slot decode as `bson.D` by default*. The type assertion to `bson.M` silently fails, and every reaction response echoes `"count": 0` even while MongoDB has the right number on disk.
- **The Aha:** "Stored accurately in WiredTiger" and "decoded into the Go map type you expected" are independent failure modes. Untyped BSON trees mix maps and ordered element slices.
- **The Enforcement:** `bsonMapValue` inspects all three representations the driver or caller can produce (`bson.M`, `map[string]any`, and `bson.D`), and our integration suite asserts the echoed HTTP count across double-react and double-unreact cycles — which is how we caught the bug before release.

---

### 4. `$vectorSearch` Indexes Are Strict, Asynchronous, and Starved by Small Candidate Pools

- **The Trap:** Treating `SearchIndexes().CreateOne` like `Indexes().CreateOne` and assuming four things: (1) every replica set supports it, (2) the index is queryable the instant `CreateOne` returns `nil`, (3) any document field can go into `$vectorSearch.filter`, and (4) `numCandidates: limit * 2` is plenty. Every single assumption breaks: plain `mongod` has no `mongot` search process; Atlas builds vector indexes *asynchronously* in the background; `$vectorSearch` errors at query time if `filter` references a path not explicitly declared as `type: "filter"` in the index definition; and in a shared multi-tenant HNSW graph, a tiny `numCandidates` starves recall when one namespace owns a small fraction of the vectors.
- **The Aha:** Vector indexes have a fundamentally different lifecycle and planner from B-tree indexes. Boot must tolerate their absence, the index schema must pre-commit to its exact filter paths, and candidate over-sampling has to absorb tenant skew.
- **The Enforcement:** `ensureResourceVectorIndex` declares `namespaceId`, `type`, and `visibility` as explicit `type: "filter"` fields alongside the 768-dim cosine `embedding`, logs and continues when `mongot` isn't present (so local Docker `mongo:8` replica sets boot cleanly), over-samples `numCandidates` at `limit*10 + 100` (a floor of `110` candidates even for `limit=1`), runs open-ended `?filter=` predicates on `data.*` as a post-`$vectorSearch` `$match` (note: highly selective post-filters can therefore return fewer than `limit` rows), and maps aggregation errors while an index is still building to a clean `400` so clients fall back gracefully to `?q=` text search.

---

### 5. MongoDB Permits Only One `$text` Index — and Test Harnesses Drift From Boot

- **The Trap:** Evolving a global `$text` index (`{title: "text", summary: "text", content: "text"}`) into a tenant-scoped compound `$text` index (`{namespaceId: 1, type: 1, title: "text", ...}`) by calling `Indexes().CreateOne` at startup — and meanwhile spinning up integration tests with a hand-rolled list of `ensure*` index helpers. In production, boot crashes with `IndexOptionsConflict` because MongoDB allows **at most one text index per collection** regardless of name; in tests, forgetting to add a new `ensureReactionIndexes` helper means the suite passes against an unindexed collection until idempotency breaks.
- **The Aha:** Index migrations on single-slot index types (`$text`) require inspect-and-drop before create, and any difference between production boot and the test harness is a bug waiting to happen.
- **The Enforcement:** `ensureResourceTextIndex` inspects `Indexes().ListSpecifications`, checks whether the existing `resources_text` `KeysDocument` already leads with `namespaceId`, drops the legacy global index first (tolerating `Code 26 NamespaceNotFound` and `Code 27 IndexNotFound` on fresh databases), and then builds the tenant-prefixed replacement. And `newHarness` in `integration_test.go` runs the exact same `ensure*` slice as `main.go`, keeping production and CI index topology identical.
