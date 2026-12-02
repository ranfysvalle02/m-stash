package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// reactionsCollectionName stores one document per (app, resource, user, kind).
// The unique index on that tuple is what makes reactions idempotent: a user can
// react once with a given kind, so a counter can never be double-incremented.
const reactionsCollectionName = "_m_stash_reactions"

// maxReactionKindLength caps a reaction kind (e.g. "like", "fire").
const maxReactionKindLength = 32

// reactionRecord is the per-user reaction row. It carries no payload; its sole
// purpose is to enforce "one reaction per user per kind" via the unique index.
type reactionRecord struct {
	ID         bson.ObjectID `bson:"_id"`
	AppID      bson.ObjectID `bson:"appId"`
	ResourceID bson.ObjectID `bson:"resourceId"`
	UserID     bson.ObjectID `bson:"userId"`
	Kind       string        `bson:"kind"`
	CreatedAt  time.Time     `bson:"createdAt"`
}

func ensureReactionIndexes(ctx context.Context, database *mongo.Database) error {
	_, err := database.Collection(reactionsCollectionName).Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.D{{Key: "appId", Value: 1}, {Key: "resourceId", Value: 1}, {Key: "userId", Value: 1}, {Key: "kind", Value: 1}}, Options: options.Index().SetUnique(true)},
		{Keys: bson.D{{Key: "resourceId", Value: 1}}},
	})
	return err
}

// validateReactionKind enforces a short, URL-safe kind so the stored counter path
// data.reactions.<kind> is always a safe field name.
func validateReactionKind(kind string) error {
	if kind == "" || len(kind) > maxReactionKindLength {
		return errors.New("reaction kind must be 1 to 32 characters")
	}
	for _, character := range kind {
		if !unicode.IsLower(character) && !unicode.IsDigit(character) && character != '_' && character != '-' {
			return errors.New("reaction kind may contain only lowercase letters, numbers, _ or -")
		}
	}
	return nil
}

// feedAuthor is the public identity denormalized onto each feed entry.
type feedAuthor struct {
	Slug        string `bson:"slug" json:"slug"`
	DisplayName string `bson:"displayName" json:"displayName"`
	AvatarURL   string `bson:"avatarURL,omitempty" json:"avatarURL,omitempty"`
}

// feedItem is one public record in the cross-user feed, stamped with its author.
type feedItem struct {
	ID        bson.ObjectID `bson:"_id" json:"-"`
	Type      string        `bson:"type" json:"type"`
	Slug      string        `bson:"slug" json:"slug"`
	Title     string        `bson:"title" json:"title"`
	Summary   string        `bson:"summary,omitempty" json:"summary,omitempty"`
	Author    feedAuthor    `bson:"author" json:"author"`
	CreatedAt time.Time     `bson:"createdAt" json:"createdAt"`
	UpdatedAt time.Time     `bson:"updatedAt" json:"updatedAt"`
}

// handlePublicFeed serves GET /v1/public/feed/{type}: a read-only, anonymous,
// newest-first feed of public records whose owning personal namespace is public,
// each stamped with its author. It is a cross-user READ only; there is no feed
// write path, no follower graph, and no third scope — a user still only ever
// writes their own records, exactly as before.
func (app *application) handlePublicFeed(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/v1/public/feed/"), "/")
	if rest == "" || strings.Contains(rest, "/") {
		writeError(w, http.StatusNotFound, "Feed not found")
		return
	}
	typeName := normalizeResourcePathSegment(rest)
	if err := validateResourceType(typeName); err != nil {
		writeError(w, http.StatusNotFound, "Feed not found")
		return
	}
	appID, ok := appIDFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusNotFound, "Feed not found")
		return
	}
	limit, cursor, err := parseResourcePage(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	matchFilter := bson.M{"appId": appID, "type": typeName, "visibility": publicVisibility, "namespacePublic": true}
	if cursor != nil {
		cursorFilter, err := resourceCursorFilter(cursor)
		if err != nil {
			writeError(w, http.StatusBadRequest, "cursor is invalid")
			return
		}
		matchFilter = mergeResourceFilter(matchFilter, bson.M{"$or": cursorFilter["$or"]})
	}

	pipeline := mongo.Pipeline{
		bson.D{{Key: "$match", Value: matchFilter}},
		bson.D{{Key: "$sort", Value: bson.D{{Key: "createdAt", Value: -1}, {Key: "_id", Value: -1}}}},
		bson.D{{Key: "$limit", Value: int64(limit + 1)}},
		bson.D{{Key: "$lookup", Value: bson.D{
			{Key: "from", Value: namespaceCollectionName},
			{Key: "localField", Value: "namespaceId"},
			{Key: "foreignField", Value: "_id"},
			{Key: "as", Value: "author"},
		}}},
		bson.D{{Key: "$set", Value: bson.D{{Key: "author", Value: bson.D{{Key: "$arrayElemAt", Value: bson.A{"$author", 0}}}}}}},
		bson.D{{Key: "$project", Value: bson.D{
			{Key: "type", Value: 1}, {Key: "slug", Value: 1}, {Key: "title", Value: 1}, {Key: "summary", Value: 1},
			{Key: "createdAt", Value: 1}, {Key: "updatedAt", Value: 1},
			{Key: "author", Value: bson.D{
				{Key: "slug", Value: "$author.slug"},
				{Key: "displayName", Value: "$author.displayName"},
				{Key: "avatarURL", Value: "$author.avatarURL"},
			}},
		}}},
	}
	cursorResult, err := app.database.Collection(resourceCollectionName).Aggregate(r.Context(), pipeline)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Could not load feed")
		return
	}
	defer cursorResult.Close(r.Context())
	items := make([]feedItem, 0)
	if err := cursorResult.All(r.Context(), &items); err != nil {
		writeError(w, http.StatusInternalServerError, "Could not decode feed")
		return
	}
	var nextCursor any
	if len(items) > limit {
		last := items[limit-1]
		nextCursor = encodeResourceCursor(last.CreatedAt, last.ID)
		items = items[:limit]
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": items, "page": map[string]any{"limit": limit, "nextCursor": nextCursor}})
}

// handleSharedReaction implements POST/DELETE
// /v1/shared/resources/{type}/{slug}/reactions/{kind}. A reaction is a per-user,
// idempotent toggle: the unique index guarantees one row per (app, resource,
// user, kind), and the counter at data.reactions.<kind> is incremented only when
// a row is actually inserted (or decremented only when one is actually deleted),
// both inside the same transaction. It is a scoped write to a visible shared
// record — not a cross-user write — so the ownership model is unchanged.
func (app *application) handleSharedReaction(w http.ResponseWriter, r *http.Request, claims *Claims, rawType, rawSlug, rawKind string) {
	if r.Method != http.MethodPost && r.Method != http.MethodDelete {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	if claims == nil || claims.Role == sharedServiceRole {
		writeError(w, http.StatusForbidden, "Reactions require a signed-in user")
		return
	}
	typeName := normalizeResourcePathSegment(rawType)
	if err := validateResourceType(typeName); err != nil {
		writeError(w, http.StatusNotFound, "Resource not found")
		return
	}
	slug := normalizeResourcePathSegment(rawSlug)
	if err := validateResourceSlug(slug); err != nil {
		writeError(w, http.StatusNotFound, "Resource not found")
		return
	}
	kind := normalizeResourcePathSegment(rawKind)
	if err := validateReactionKind(kind); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	userID, err := bson.ObjectIDFromHex(claims.UID)
	if err != nil {
		writeError(w, http.StatusForbidden, "Invalid authenticated user")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	namespace, err := app.sharedNamespace(ctx)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeError(w, http.StatusNotFound, "Shared namespace is not configured")
			return
		}
		writeError(w, http.StatusInternalServerError, "Could not load shared namespace")
		return
	}
	// A user may only react to a record they can actually see.
	resourceFilter := bson.M{"namespaceId": namespace.ID, "type": typeName, "slug": slug}
	if visibility := visibleToAuthenticatedUser(claims); len(visibility) > 0 {
		resourceFilter["visibility"] = visibility
	}
	field := "data.reactions." + kind
	reactions := app.database.Collection(reactionsCollectionName)
	resources := app.database.Collection(resourceCollectionName)
	now := time.Now().UTC()
	adding := r.Method == http.MethodPost

	result, err := app.executeMutationWithOutbox(ctx, claims, resourceCollectionName, "reaction", func(transactionContext context.Context) (mutationOutcome, error) {
		var resource Resource
		if err := resources.FindOne(transactionContext, resourceFilter).Decode(&resource); err != nil {
			return mutationOutcome{}, err
		}
		if adding {
			// Check-then-insert rather than catch-the-duplicate: a duplicate-key
			// write error aborts the surrounding transaction, so it cannot be
			// swallowed into a no-op. The unique index still guards the rare
			// concurrent double-insert (which aborts and never double-counts).
			reactionKey := bson.M{"appId": resource.AppID, "resourceId": resource.ID, "userId": userID, "kind": kind}
			existing, err := reactions.CountDocuments(transactionContext, reactionKey)
			if err != nil {
				return mutationOutcome{}, err
			}
			if existing > 0 {
				return mutationOutcome{Result: resource}, nil // already reacted: idempotent no-op
			}
			reaction := reactionRecord{ID: bson.NewObjectID(), AppID: resource.AppID, ResourceID: resource.ID, UserID: userID, Kind: kind, CreatedAt: now}
			if _, err := reactions.InsertOne(transactionContext, reaction); err != nil {
				return mutationOutcome{}, err
			}
		} else {
			deleteResult, err := reactions.DeleteOne(transactionContext, bson.M{"appId": resource.AppID, "resourceId": resource.ID, "userId": userID, "kind": kind})
			if err != nil {
				return mutationOutcome{}, err
			}
			if deleteResult.DeletedCount == 0 {
				return mutationOutcome{Result: resource}, nil // not reacted: idempotent no-op
			}
		}
		delta := 1
		operation := "add"
		if !adding {
			delta = -1
			operation = "remove"
		}
		var updated Resource
		if err := resources.FindOneAndUpdate(
			transactionContext,
			bson.M{"_id": resource.ID},
			bson.M{"$inc": bson.M{field: delta}, "$set": bson.M{"updatedAt": now}},
			options.FindOneAndUpdate().SetReturnDocument(options.After),
		).Decode(&updated); err != nil {
			return mutationOutcome{}, err
		}
		return mutationOutcome{Result: updated, Event: &mutationEvent{
			Type:        mutationEventType(resourceCollectionName, "reaction"),
			ResourceID:  updated.ID.Hex(),
			NamespaceID: namespace.ID.Hex(),
			Data:        bson.M{"kind": kind, "op": operation},
		}}, nil
	})
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeError(w, http.StatusNotFound, "Resource not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Could not update reaction")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{
		"kind":    kind,
		"count":   reactionCountOf(result, kind),
		"reacted": adding,
	}})
}

// reactionCountOf reads the current counter for a kind from a mutation result,
// tolerating the several numeric types MongoDB may decode a counter into.
func reactionCountOf(result any, kind string) int64 {
	resource, ok := result.(Resource)
	if !ok || resource.Data == nil {
		return 0
	}
	return toInt64(bsonMapValue(resource.Data["reactions"], kind))
}

// bsonMapValue looks up a key in a decoded BSON sub-document, tolerating every
// shape the driver may produce for a nested document: bson.M, a plain map, or
// bson.D (the default for a document nested inside a bson.M field).
func bsonMapValue(value any, key string) any {
	switch sub := value.(type) {
	case bson.M:
		return sub[key]
	case map[string]any:
		return sub[key]
	case bson.D:
		for _, element := range sub {
			if element.Key == key {
				return element.Value
			}
		}
	}
	return nil
}

func toInt64(value any) int64 {
	switch number := value.(type) {
	case int32:
		return int64(number)
	case int64:
		return number
	case int:
		return int64(number)
	case float64:
		return int64(number)
	default:
		return 0
	}
}
