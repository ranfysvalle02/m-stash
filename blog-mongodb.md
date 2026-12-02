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

When we built these capabilities into **m-stash**, we started from a different premise:

> **The database you already require is the framework. Use the engines, not the add-ons.**

m-stash mandates exactly one piece of infrastructure — a MongoDB **replica set**. That single requirement, it turns out, already contains realtime, transactions, an outbox, full-text and vector search, TTL lifecycles, and a clean path onto a customer's own Atlas. The "magic" is that there is no magic. It's just MongoDB, used deliberately.

And all of it hangs off one invariant.

---

## The invariant: ownership is a *query*, not a rule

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

`base` is the identity. `extra` is whatever the request asked for. They are joined with `$and`, never replaced, so a user filter can shrink the result set but can never escape the tenant scope. There is no code path that queries resources without first building `base` from the token.

Hold onto that sentence — *the scope filter is the identity* — because every MongoDB engine below plugs into the **same** filter. Realtime, search, feeds, and vectors don't each re-implement "who can see this." They inherit it.

---

## Act I — One replica set, every engine

m-stash refuses to boot against a standalone `mongod`:

```go
func verifyTransactionSupport(ctx context.Context, client *mongo.Client) error { /* hello.setName must be present */ }
```

That looks like a transactions check, and it is — signups write a user, namespace, and membership in one ACID transaction. But a replica set is also the key that unlocks **Change Streams** (the oplog is the event source), **pre-images** (for delete events), and Atlas **Search / Vector Search**. One prerequisite, already required on day one, quietly licensed every feature in this post. No new infra was ever added; the capability was always sitting in the database.

---

## Act II — The transactional outbox: one write, two readers

Before realtime or search, m-stash needed mutations to be *facts* other systems can trust. The pattern is the transactional outbox, and it's eleven lines of intent:

```go
result, err := session.WithTransaction(ctx, func(txCtx context.Context) (any, error) {
    outcome, err := mutate(txCtx)          // the actual create/update/delete
    if err != nil { return nil, err }
    if outcome.Event == nil { return outcome.Result, nil }
    event := newOutboxEvent(/* ... */ outcome.Event)   // m-stash.<collection>.<action>.v1
    if _, err := app.database.Collection(outboxCollectionName).InsertOne(txCtx, event); err != nil {
        return nil, fmt.Errorf("write outbox event: %w", err)
    }
    return outcome.Result, nil
}, options.Transaction().SetWriteConcern(writeconcern.Majority()))
```

The record change and its event commit together or not at all, at majority write concern. There is no window where a webhook fired for a write that rolled back, or a write landed with no event. One collection, `_m_stash_outbox`, becomes the deployment's durable, ordered log of everything that happened.

Here's the leverage: **the same outbox feeds two very different consumers.** A delivery worker tails it to call webhooks. And — new in this release — an embedding worker tails the *exact same* collection by `_id` high-water mark to backfill vectors for semantic search. Add a third consumer tomorrow and you've written zero new write-path code. The write path never learned that search exists.

---

## Act III — Change Streams become realtime, already scoped

With a replica set, realtime isn't a new service — it's a cursor. m-stash opens **one** deployment-wide change stream on the resources collection and fans it out to every open Server-Sent Events connection. No Redis, no socket cluster, no second process.

```mermaid
flowchart LR
  A[Mutation commits<br/>outbox in same txn] -->|oplog| B[One Change Stream<br/>TryNext + MaxAwaitTime]
  B --> C[normalize:<br/>insert→created, update→updated,<br/>delete→removed from pre-image]
  C --> D{per-subscriber<br/>accept(event)}
  D -->|owner: all of my namespace| E[/v1/me/stream/]
  D -->|viewer: visible only;<br/>out-of-view update → removed| F[/v1/shared/stream/]
```

Three details carry the whole design, and each is a MongoDB feature used on purpose:

- **Idle-cheap.** The loop uses `stream.TryNext` with `SetMaxAwaitTime(1s)` instead of a blocking `Next`, so when the feature is toggled off or nobody is listening, the hub drops the cursor and holds nothing open.
- **Deletes don't leak.** A delete carries no post-image, so the stream is opened with `FullDocumentBeforeChange: WhenAvailable` (pre-images enabled best-effort at boot). If the pre-image isn't there, the delete is *dropped* rather than emitting a bare id to someone who shouldn't know the record existed.
- **Scope-shaped per viewer.** Each subscriber gets an `accept` function — and it reuses the very same visibility logic as the REST layer. A privileged viewer sees everything in the namespace; a plain viewer only sees authenticated/public records, and an update that pushes a record *out* of their view is rewritten to a `removed` event so their UI drops it instead of going stale. A private delete they could never see is dropped entirely.

```go
func shapeSharedStreamEvent(event realtimeEvent, namespaceID bson.ObjectID, canSeeAll bool) (realtimeEvent, bool) {
    if event.NamespaceID != namespaceID { return realtimeEvent{}, false }
    if canSeeAll { return event, true }
    if event.Visibility == authenticatedVisibility || event.Visibility == publicVisibility { return event, true }
    if event.Kind == "removed" { return realtimeEvent{}, false }
    hidden := event; hidden.Kind = "removed"; return hidden, true // left my view → tell me to drop it
}
```

The realtime layer did not invent a second authorization model. It is the ownership invariant, streamed.

---

## Act IV — Atlas Vector Search, where the pre-filter *is* the identity

Semantic search is where multi-tenant systems most often bleed. The number-one production AI bug is a vector query that recalls *another user's* embeddings, because the similarity search ran first and the tenant check was a fallible afterthought.

m-stash makes that impossible by construction. The tenant scope isn't a filter the developer remembers to add — it's a **mandatory pre-filter on the `$vectorSearch` stage itself**, built from the same identity as every other query:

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
        {Key: "filter", Value: vectorFilter},   // ← the API's identity, not a WHERE someone remembered
    }}},
    // ...project the record + its vectorSearchScore
}
```

Atlas applies the filter *while* traversing the vector index, so the nearest-neighbor search is physically confined to the caller's namespace and type before a single candidate is scored. There is no version of `?semantic=` that returns a record the REST API would have hidden. And because it's gated behind a toggle that defaults off, a deployment without an embedding model or a vector index degrades to a clean `400` — the feature is absent, never half-safe.

---

## Act V — A social app, and nobody wrote an authorization rule

The crowd-pleaser demo is a public gallery with likes. In most stacks that means a feed service, a follower graph, and a comments table — three new write surfaces, three new ways to leak. m-stash adds the *experience* without adding a scope.

A **feed** is not a new kind of data; it's an aggregation over data that already exists — public records whose owner made their namespace public — joined to their author:

```text
$match { appId, type, visibility: public, namespacePublic: true }
  → $sort { createdAt: -1, _id: -1 }   (keyset-paginated, index-backed)
  → $limit
  → $lookup author from namespaces
```

A **reaction** is a transactional counter, not a relationship. A unique index on `(appId, resourceId, userId, kind)` makes "one reaction per user per kind" a database guarantee, and the count is maintained with a `$inc` in the *same* transaction that records the reaction. Every user still writes only their own records; MongoDB does the fan-in. There is no follower graph, no cross-user write, and no third scope — the moat is exactly as wide as it was before the gallery existed.

That's the whole pitch of this act: *"I added a social surface and never wrote one authorization rule,"* because the only writable thing is still your own record, and a like is a counter.

---

## Act VI — The funnel: graduate to your own Atlas

The last act turns the product into a growth loop for the database underneath it. When an app outgrows the shared cluster, the owner can **graduate to their own Atlas** — in place, same publishable key, same frontend, zero rewrite.

Two problems usually make "bring your own database" a project. m-stash dissolves both with MongoDB primitives:

- **Where does the secret live?** A BYO connection string is a credential. Rather than stand up a KMS, m-stash derives a stable AES-256 key from the secret the deployment already has, domain-separated so it can't be confused with JWT signing:

  ```go
  func (app *application) tenantEncryptionKey() [32]byte {
      return sha256.Sum256([]byte(app.config.JWTSecret + "|m-stash-tenant-uri-v1"))
  }
  ```

  The URI is verified by a throwaway ping, encrypted at rest with AES-GCM, and never echoed back — the console only ever sees the host and a verified-at timestamp. No new env var, no new key infrastructure.

- **How does the data move?** Export is just the database's own canonical format: a streamed JSONL bundle of the owner's namespaces, records, memberships, and reactions as MongoDB Extended JSON — proof there is no lock-in. Migration reuses a pooled client per graduated app and copies collections with `ReplaceOne(..., upsert=true)` keyed by `_id`, so it's safe to re-run.

The strategic shape: m-stash is the safest, fastest front door to MongoDB for every AI-built app — and the door opens straight onto the customer's own Atlas cluster. **Adoption of the front door becomes adoption of the database.**

---

## Epilogue: the architecture that stays boring

Everything above is additive and toggle-gated. Turn `REALTIME` and `SEMANTIC` off and m-stash serves byte-for-byte what it did before; the stream endpoints answer `503`, `?semantic=` answers `400`, and nothing else changes. No feature added a required environment variable or a new piece of infrastructure, because the replica set was always there and the outbox, change stream, and search indexes all ride on it.

The through-line is the same one that governs authentication in [the auth write-up](blog-auth.md): find the one invariant worth protecting — here, *the scope filter is the identity* — and make every new capability inherit it instead of re-deriving it. Realtime inherits it. Vector search inherits it. The feed inherits it. That's why four features that are usually four new services and four new leak surfaces are, in m-stash, one change stream, one aggregation, one vector filter, and one encrypted URI — all narrowing the same `base`.

Want the two-minute version you can run live? It's in the [5-minute demo script](demo.md).

---

## Appendix: Five MongoDB traps worth calling out

The narrative covers the happy path. These five are the quiet seams — each formatted as **The Trap → The Aha → The Enforcement**.

---

### 1. A raw query language is an injection surface

- **The Trap:** Exposing `?filter=` and forwarding the JSON straight into `Find`. Now a tenant can send `{"$where": "sleep(10000)"}`, project fields they shouldn't, or drop the tenant scope entirely.
- **The Aha:** "Let the client query" and "let the client write MongoDB operators" are different decisions. You can have rich, ad-hoc reads *without* a passthrough — if the server owns the operator set.
- **The Enforcement:** `?filter=` is compiled, not forwarded. A closed allow-list of operators (`$gte`, `$in`, `$and`, …) over `data.*` and a few timestamp fields; anything else — `$where`, unknown operators, non-allowlisted fields, operator-shaped keys — is rejected with `400`. The compiled result is then `$and`-ed onto the identity `base`, so even a valid filter can only narrow scope.

---

### 2. A duplicate-key write aborts the whole transaction

- **The Trap:** Making reactions idempotent by catching the unique-index `DuplicateKeyError` from `InsertOne` *inside* the transaction and treating it as a no-op. It doesn't work: in MongoDB, a write error aborts the transaction, so the commit fails anyway and the user sees a `500` on their second tap.
- **The Aha:** Inside a transaction, you cannot "catch and continue" past a write conflict. You have to avoid the conflicting write, not recover from it.
- **The Enforcement:** The adding path does a `CountDocuments` check first and returns a clean idempotent no-op when the reaction already exists; the unique index still guards the rare concurrent double-insert (which aborts and simply never double-counts). Idempotency becomes a read-then-maybe-write, not a try-catch.

---

### 3. A nested document doesn't always decode the way you expect

- **The Trap:** Reading a counter back from a `bson.M` field and type-asserting the nested sub-document to `bson.M` / `map[string]any`. The driver can decode a document nested inside a `bson.M` as a `bson.D`, so the assertion silently falls through and your freshly-incremented like count reports `0`.
- **The Aha:** "It's stored correctly" and "I read it back correctly" are separate guarantees. The storage was always right; the *decode* assumed one shape.
- **The Enforcement:** A small `bsonMapValue` helper looks up a key across all three shapes the driver can produce — `bson.M`, `map[string]any`, and `bson.D` — so the echoed count matches what's on disk. An integration test now asserts the returned count, which is how the bug was caught in the first place.

---

### 4. Vector relevance filtering is not the same as scoping

- **The Trap:** Running `$vectorSearch` unfiltered and then `$match`-ing the tenant afterward "for performance," or treating the ANN score threshold as if it were an access boundary.
- **The Aha:** A post-filter can hide rows from the response, but the nearest-neighbor traversal already *touched* every tenant's vectors — and one forgotten `$match` leaks them. The scope has to constrain the index traversal itself.
- **The Enforcement:** The tenant scope is the `filter` field *of the `$vectorSearch` stage*, applied during index traversal, built from the same `(namespaceId, type, visibility)` identity as every REST read. Cross-tenant recall isn't blocked downstream; it's never reachable.

---

### 5. Every new collection has a lifecycle and an index contract

- **The Trap:** Adding `_m_stash_reactions` and an embeddings high-water-mark collection, getting the feature working, and forgetting that a multi-tenant collection must also be indexed at boot and swept on tenant deletion.
- **The Aha:** "Feature complete" in a multi-tenant system includes *reaping* and *indexing*. A missing unique index turns idempotency into double-counts; an unreaped collection is a slow tenant-data leak when a sandbox expires.
- **The Enforcement:** Indexes are created idempotently at boot (`ensureReactionIndexes`, the compound wildcard and tenant-prefixed text indexes, the feed index, the vector index best-effort), and TTL indexes already reap ephemeral sandboxes, OAuth tickets, and the vibe run ledger. The integration harness runs the same `ensure*` functions as production boot, so "works in prod, not in tests" can't drift.
