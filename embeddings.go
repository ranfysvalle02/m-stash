package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const (
	// embedStateCollection tracks the embedding worker's high-water mark over the
	// outbox so it consumes mutation events exactly once without competing with
	// the webhook worker's delivery-state machine.
	embedStateCollection = "_m_stash_embed_state"
	embedStateID         = "resources"
	// embeddingDimensions matches Gemini text-embedding-004's output and the
	// vector index. A different embed model needs a matching index.
	embeddingDimensions     = 768
	resourceVectorIndexName = "resources_vector"
	// maxEmbeddingInputChars caps how much record text is embedded per call.
	maxEmbeddingInputChars = 8000
)

// embeddingHTTPClient is dedicated to the embedding endpoint so its timeout is
// independent of request contexts and the generative model client.
var embeddingHTTPClient = &http.Client{Timeout: 20 * time.Second}

// semanticEnabled reports whether semantic search is on for this deployment,
// honoring any live operator override.
func (app *application) semanticEnabled(ctx context.Context) bool {
	return app.effectiveSettings(ctx).Semantic
}

// embeddingModelName resolves the configured embedding model with a safe default.
func (app *application) embeddingModelName() string {
	if model := strings.TrimSpace(app.config.GeminiEmbedModel); model != "" {
		return model
	}
	return "text-embedding-004"
}

// embedText returns the embedding vector for a piece of text using the same
// Gemini key as the vibe lab. The key rides in a header, never the URL.
func (app *application) embedText(ctx context.Context, text string) ([]float32, error) {
	model := app.embeddingModelName()
	body := map[string]any{
		"model":   "models/" + model,
		"content": map[string]any{"parts": []map[string]any{{"text": text}}},
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, geminiAPIBase+model+":embedContent", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("x-goog-api-key", app.config.GeminiAPIKey)
	response, err := embeddingHTTPClient.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("embedding model returned status %d: %s", response.StatusCode, clampString(string(raw), 200))
	}
	var parsed struct {
		Embedding struct {
			Values []float32 `json:"values"`
		} `json:"embedding"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	if len(parsed.Embedding.Values) == 0 {
		return nil, errors.New("embedding model returned no vector")
	}
	return parsed.Embedding.Values, nil
}

// embeddableText joins a record's human-readable fields into the text the model
// embeds, capped so a huge record never blows the embedding request budget.
func embeddableText(resource Resource) string {
	text := strings.TrimSpace(strings.Join([]string{resource.Title, resource.Summary, resource.Content}, "\n"))
	if len(text) > maxEmbeddingInputChars {
		text = text[:maxEmbeddingInputChars]
	}
	return text
}

// ensureResourceVectorIndex best-effort creates the Atlas Vector Search index
// used by ?semantic=. It is non-fatal: a non-Atlas deployment (plain replica
// set) cannot host vector indexes, so the call is logged and semantic search
// degrades to a clear 400 at query time.
func ensureResourceVectorIndex(ctx context.Context, database *mongo.Database) {
	definition := bson.M{"fields": bson.A{
		bson.M{"type": "vector", "path": "embedding", "numDimensions": embeddingDimensions, "similarity": "cosine"},
		bson.M{"type": "filter", "path": "namespaceId"},
		bson.M{"type": "filter", "path": "type"},
		bson.M{"type": "filter", "path": "visibility"},
	}}
	_, err := database.Collection(resourceCollectionName).SearchIndexes().CreateOne(ctx, mongo.SearchIndexModel{
		Definition: definition,
		Options:    options.SearchIndexes().SetName(resourceVectorIndexName).SetType("vectorSearch"),
	})
	if err != nil && !strings.Contains(err.Error(), "already exists") {
		log.Printf("⚠️  Vector search index unavailable (semantic search needs Atlas Vector Search): %v", err)
	}
}

// embedState is the embedding worker's resumable progress marker.
type embedState struct {
	ID     string        `bson:"_id"`
	LastID bson.ObjectID `bson:"lastId"`
}

// embeddingWorker tails the outbox and (re)embeds the record behind each resource
// mutation. It is a read-only consumer of the outbox — it never touches delivery
// state — so it runs safely alongside the webhook worker, and it no-ops entirely
// unless semantic search and an embedding key are both configured.
type embeddingWorker struct {
	app       *application
	interval  time.Duration
	batchSize int
	stop      chan struct{}
	done      chan struct{}
}

func newEmbeddingWorker(app *application) *embeddingWorker {
	return &embeddingWorker{
		app:       app,
		interval:  5 * time.Second,
		batchSize: 25,
		stop:      make(chan struct{}),
		done:      make(chan struct{}),
	}
}

func (worker *embeddingWorker) Start() {
	go worker.run()
}

func (worker *embeddingWorker) Stop(ctx context.Context) {
	close(worker.stop)
	select {
	case <-worker.done:
	case <-ctx.Done():
	}
}

func (worker *embeddingWorker) run() {
	defer close(worker.done)
	ticker := time.NewTicker(worker.interval)
	defer ticker.Stop()
	for {
		select {
		case <-worker.stop:
			return
		case <-ticker.C:
			ctx := context.Background()
			if !worker.app.semanticEnabled(ctx) || !worker.app.vibeEnabled() {
				continue
			}
			if _, err := worker.processBatch(ctx); err != nil {
				worker.app.logger.Warn("embedding batch failed", "error", err)
			}
		}
	}
}

// processBatch embeds the resources behind the next unprocessed outbox events,
// advancing the high-water mark only past events it successfully handled so a
// transient embedding failure is retried rather than skipped.
func (worker *embeddingWorker) processBatch(ctx context.Context) (int, error) {
	state := worker.loadState(ctx)
	filter := bson.M{"resource.collection": resourceCollectionName}
	if !state.LastID.IsZero() {
		filter["_id"] = bson.M{"$gt": state.LastID}
	}
	cursor, err := worker.app.database.Collection(outboxCollectionName).Find(
		ctx, filter,
		options.Find().SetSort(bson.D{{Key: "_id", Value: 1}}).SetLimit(int64(worker.batchSize)),
	)
	if err != nil {
		return 0, err
	}
	var events []outboxEvent
	if err := cursor.All(ctx, &events); err != nil {
		return 0, err
	}
	processed := 0
	for index := range events {
		if err := worker.embedEvent(ctx, events[index]); err != nil {
			// Save progress up to the last good event and retry this one next tick.
			worker.saveState(ctx, state.LastID)
			return processed, err
		}
		state.LastID = events[index].ID
		processed++
	}
	if processed > 0 {
		worker.saveState(ctx, state.LastID)
	}
	return processed, nil
}

func (worker *embeddingWorker) loadState(ctx context.Context) embedState {
	var state embedState
	if err := worker.app.database.Collection(embedStateCollection).FindOne(ctx, bson.M{"_id": embedStateID}).Decode(&state); err != nil {
		return embedState{ID: embedStateID}
	}
	return state
}

func (worker *embeddingWorker) saveState(ctx context.Context, lastID bson.ObjectID) {
	_, err := worker.app.database.Collection(embedStateCollection).UpdateOne(
		ctx,
		bson.M{"_id": embedStateID},
		bson.M{"$set": bson.M{"lastId": lastID}},
		options.UpdateOne().SetUpsert(true),
	)
	if err != nil {
		worker.app.logger.Warn("embedding state save failed", "error", err)
	}
}

// embedEvent embeds the single resource referenced by an outbox event. Missing
// records (deleted) and already-current embeddings are skipped without error.
func (worker *embeddingWorker) embedEvent(ctx context.Context, event outboxEvent) error {
	resourceID, err := bson.ObjectIDFromHex(event.Resource.ID)
	if err != nil {
		return nil // not a document-scoped event (e.g. a slug-only delete); nothing to embed
	}
	var resource Resource
	if err := worker.app.database.Collection(resourceCollectionName).FindOne(ctx, bson.M{"_id": resourceID}).Decode(&resource); err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			return nil
		}
		return err
	}
	if resource.EmbeddedAt != nil && resource.EmbeddingModel == worker.app.embeddingModelName() && !resource.UpdatedAt.After(*resource.EmbeddedAt) {
		return nil // embedding already reflects the current content
	}
	text := embeddableText(resource)
	if text == "" {
		return nil
	}
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	vector, err := worker.app.embedText(callCtx, text)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	_, err = worker.app.database.Collection(resourceCollectionName).UpdateOne(
		ctx,
		bson.M{"_id": resourceID},
		bson.M{"$set": bson.M{"embedding": vector, "embeddingModel": worker.app.embeddingModelName(), "embeddedAt": now}},
	)
	return err
}

// writeSemanticResourceSearch answers a ?semantic= query on the authenticated
// me/shared lists with Atlas $vectorSearch. The tenant scope (namespaceId, type,
// and the caller's visibility) is a MANDATORY pre-filter on the vector stage, so
// semantic search can never return another user's or another type's records.
// Every failure mode degrades to a clear 4xx so the client can fall back to a
// normal list or text ?q= search.
func (app *application) writeSemanticResourceSearch(w http.ResponseWriter, r *http.Request, namespace Namespace, typeName string, visibilityFilter, userFilter, projection bson.M, query string, limit int) {
	if !app.semanticEnabled(r.Context()) {
		writeError(w, http.StatusBadRequest, "Semantic search is not enabled for this deployment")
		return
	}
	if !app.vibeEnabled() {
		writeError(w, http.StatusBadRequest, "Semantic search requires an embedding model (set GEMINI_API_KEY)")
		return
	}
	callCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	vector, err := app.embedText(callCtx, query)
	if err != nil {
		app.logger.Warn("semantic query embedding failed", "error", err)
		writeError(w, http.StatusBadGateway, "Could not embed the search query")
		return
	}

	vectorFilter := bson.M{"namespaceId": namespace.ID, "type": typeName}
	if len(visibilityFilter) > 0 {
		vectorFilter["visibility"] = visibilityFilter
	}
	projection["score"] = bson.M{"$meta": "vectorSearchScore"}
	pipeline := mongo.Pipeline{
		bson.D{{Key: "$vectorSearch", Value: bson.D{
			{Key: "index", Value: resourceVectorIndexName},
			{Key: "path", Value: "embedding"},
			{Key: "queryVector", Value: vector},
			{Key: "numCandidates", Value: int64(limit*10 + 100)},
			{Key: "limit", Value: int64(limit)},
			{Key: "filter", Value: vectorFilter},
		}}},
	}
	if len(userFilter) > 0 {
		pipeline = append(pipeline, bson.D{{Key: "$match", Value: userFilter}})
	}
	pipeline = append(pipeline, bson.D{{Key: "$project", Value: projection}})

	cursor, err := app.database.Collection(resourceCollectionName).Aggregate(r.Context(), pipeline)
	if err != nil {
		app.logger.Warn("semantic search aggregation failed", "error", err)
		writeError(w, http.StatusBadRequest, "Semantic search is unavailable (no vector index on this deployment)")
		return
	}
	defer cursor.Close(r.Context())
	results := make([]resourceSearchResult, 0)
	if err := cursor.All(r.Context(), &results); err != nil {
		writeError(w, http.StatusInternalServerError, "Could not decode semantic results")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": results, "page": map[string]any{"limit": limit, "mode": "semantic"}})
}
