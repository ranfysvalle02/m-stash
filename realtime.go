package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// realtimeSubscriberBuffer bounds a single SSE subscriber's pending events. A
// subscriber that falls behind drops events instead of back-pressuring the
// shared change stream; clients recover missed state with a plain list refetch.
const realtimeSubscriberBuffer = 64

// realtimeHeartbeat keeps proxies and load balancers from idling out an open SSE
// connection and lets the server notice a client that has gone away.
const realtimeHeartbeat = 25 * time.Second

// realtimeAwait bounds how long a single change-stream poll waits for an event
// before the hub re-checks whether it should still be streaming (feature toggled
// off, or every subscriber disconnected), so an idle deployment holds no cursor.
const realtimeAwait = time.Second

// realtimeChange is the subset of a resources change-stream event we decode.
type realtimeChange struct {
	OperationType string `bson:"operationType"`
	DocumentKey   struct {
		ID bson.ObjectID `bson:"_id"`
	} `bson:"documentKey"`
	FullDocument             *Resource `bson:"fullDocument"`
	FullDocumentBeforeChange *Resource `bson:"fullDocumentBeforeChange"`
}

// realtimeEvent is the normalized, scope-shaped event fanned out to subscribers.
// Internal scoping fields (NamespaceID, AppID) are never serialized to clients.
type realtimeEvent struct {
	Kind        string        `json:"kind"` // created | updated | removed
	ID          string        `json:"id"`
	Type        string        `json:"type"`
	Slug        string        `json:"slug"`
	Visibility  string        `json:"visibility"`
	OccurredAt  time.Time     `json:"occurredAt"`
	NamespaceID bson.ObjectID `json:"-"`
	AppID       bson.ObjectID `json:"-"`
}

// realtimeSubscriber is one open SSE connection. accept decides whether (and how)
// an event reaches it: it returns the possibly-rewritten event and false to drop.
type realtimeSubscriber struct {
	events chan realtimeEvent
	accept func(realtimeEvent) (realtimeEvent, bool)
}

// realtimeHub runs a single resources change stream for the whole deployment and
// fans each change out to the subscribers whose scope matches. One stream serves
// every connection, so realtime never multiplies load on MongoDB.
type realtimeHub struct {
	app         *application
	mu          sync.Mutex
	subscribers map[*realtimeSubscriber]struct{}
	stop        chan struct{}
	done        chan struct{}
}

func newRealtimeHub(app *application) *realtimeHub {
	return &realtimeHub{
		app:         app,
		subscribers: make(map[*realtimeSubscriber]struct{}),
		stop:        make(chan struct{}),
		done:        make(chan struct{}),
	}
}

func (hub *realtimeHub) add(subscriber *realtimeSubscriber) {
	hub.mu.Lock()
	hub.subscribers[subscriber] = struct{}{}
	hub.mu.Unlock()
}

func (hub *realtimeHub) remove(subscriber *realtimeSubscriber) {
	hub.mu.Lock()
	delete(hub.subscribers, subscriber)
	hub.mu.Unlock()
}

func (hub *realtimeHub) subscriberCount() int {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	return len(hub.subscribers)
}

func (hub *realtimeHub) dispatch(event realtimeEvent) {
	hub.mu.Lock()
	targets := make([]*realtimeSubscriber, 0, len(hub.subscribers))
	for subscriber := range hub.subscribers {
		targets = append(targets, subscriber)
	}
	hub.mu.Unlock()
	for _, subscriber := range targets {
		shaped, ok := subscriber.accept(event)
		if !ok {
			continue
		}
		select {
		case subscriber.events <- shaped:
		default:
			// Subscriber is behind; drop rather than block the shared stream.
		}
	}
}

func (hub *realtimeHub) Start() {
	go hub.run()
}

func (hub *realtimeHub) Stop(ctx context.Context) {
	close(hub.stop)
	select {
	case <-hub.done:
	case <-ctx.Done():
	}
}

// run holds a change stream only while the feature is enabled and someone is
// listening; otherwise it idles. On any stream error it backs off and retries,
// so a transient MongoDB blip never permanently stops realtime.
func (hub *realtimeHub) run() {
	defer close(hub.done)
	for {
		select {
		case <-hub.stop:
			return
		default:
		}
		if !hub.app.realtimeEnabled(context.Background()) || hub.subscriberCount() == 0 {
			if hub.sleep(realtimeAwait) {
				return
			}
			continue
		}
		if err := hub.consume(); err != nil && !errors.Is(err, context.Canceled) {
			hub.app.logger.Warn("realtime change stream ended", "error", err)
			if hub.sleep(2 * time.Second) {
				return
			}
		}
	}
}

// sleep waits for d or until Stop; it returns true when the hub is stopping.
func (hub *realtimeHub) sleep(d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-hub.stop:
		return true
	case <-timer.C:
		return false
	}
}

// consume opens one change stream and pumps events until the hub stops, the
// feature is disabled, or every subscriber has left (so an idle stream closes).
func (hub *realtimeHub) consume() error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-hub.stop:
			cancel()
		case <-ctx.Done():
		}
	}()

	pipeline := mongo.Pipeline{
		bson.D{{Key: "$match", Value: bson.D{{Key: "operationType", Value: bson.D{{Key: "$in", Value: bson.A{"insert", "update", "replace", "delete"}}}}}}},
	}
	streamOptions := options.ChangeStream().
		SetFullDocument(options.UpdateLookup).
		SetFullDocumentBeforeChange(options.WhenAvailable).
		SetMaxAwaitTime(realtimeAwait)
	stream, err := hub.app.database.Collection(resourceCollectionName).Watch(ctx, pipeline, streamOptions)
	if err != nil {
		return err
	}
	defer stream.Close(context.Background())

	for {
		if !hub.app.realtimeEnabled(ctx) || hub.subscriberCount() == 0 {
			return nil
		}
		if !stream.TryNext(ctx) {
			if err := stream.Err(); err != nil {
				return err
			}
			continue
		}
		var change realtimeChange
		if err := stream.Decode(&change); err != nil {
			hub.app.logger.Warn("realtime change decode failed", "error", err)
			continue
		}
		if event, ok := normalizeRealtimeChange(change); ok {
			hub.dispatch(event)
		}
		// A mutation just landed; nudge webhook delivery so subscribers and
		// webhook receivers both see it without waiting for the next poll tick.
		if hub.app.webhooks != nil {
			hub.app.webhooks.TriggerDrain()
		}
	}
}

// normalizeRealtimeChange maps a raw change into a scoped event. A delete carries
// no post-image, so it is scoped from the pre-image; when pre-images are not
// enabled on the collection the delete is skipped rather than leaking a bare id.
func normalizeRealtimeChange(change realtimeChange) (realtimeEvent, bool) {
	switch change.OperationType {
	case "insert":
		return resourceRealtimeEvent("created", change.FullDocument)
	case "update", "replace":
		return resourceRealtimeEvent("updated", change.FullDocument)
	case "delete":
		return resourceRealtimeEvent("removed", change.FullDocumentBeforeChange)
	default:
		return realtimeEvent{}, false
	}
}

func resourceRealtimeEvent(kind string, document *Resource) (realtimeEvent, bool) {
	if document == nil {
		return realtimeEvent{}, false
	}
	return realtimeEvent{
		Kind:        kind,
		ID:          document.ID.Hex(),
		Type:        document.Type,
		Slug:        document.Slug,
		Visibility:  document.Visibility,
		OccurredAt:  time.Now().UTC(),
		NamespaceID: document.NamespaceID,
		AppID:       document.AppID,
	}, true
}

// enableResourcePreImages best-effort turns on change-stream pre-images for the
// resources collection so delete events can be scoped and streamed. It is
// non-fatal: a server that cannot enable them simply won't stream deletes.
func enableResourcePreImages(ctx context.Context, database *mongo.Database) {
	err := database.RunCommand(ctx, bson.D{
		{Key: "collMod", Value: resourceCollectionName},
		{Key: "changeStreamPreAndPostImages", Value: bson.D{{Key: "enabled", Value: true}}},
	}).Err()
	if err != nil {
		log.Printf("⚠️  Change-stream pre-images unavailable (realtime delete events disabled): %v", err)
	}
}

// realtimeEnabled reports whether realtime streaming is on for this deployment,
// honoring any live operator override.
func (app *application) realtimeEnabled(ctx context.Context) bool {
	return app.effectiveSettings(ctx).Realtime
}

func (app *application) handleMeStream(w http.ResponseWriter, r *http.Request, claims *Claims) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	if !app.realtimeReady(w, r) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	namespace, err := app.personalNamespaceForClaims(ctx, claims)
	cancel()
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeError(w, http.StatusNotFound, "Personal namespace not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Could not load personal namespace")
		return
	}
	// The owner sees every change in their own space, at every visibility.
	accept := func(event realtimeEvent) (realtimeEvent, bool) {
		return shapePersonalStreamEvent(event, namespace.ID)
	}
	app.streamRealtime(w, r, accept)
}

// shapePersonalStreamEvent scopes an event to the owner's personal namespace.
// The owner sees every change in their own space, at every visibility; anything
// outside their namespace is dropped.
func shapePersonalStreamEvent(event realtimeEvent, namespaceID bson.ObjectID) (realtimeEvent, bool) {
	if event.NamespaceID != namespaceID {
		return realtimeEvent{}, false
	}
	return event, true
}

func (app *application) handleSharedStream(w http.ResponseWriter, r *http.Request, claims *Claims) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	if !app.realtimeReady(w, r) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	namespace, err := app.sharedNamespace(ctx)
	cancel()
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeError(w, http.StatusNotFound, "Shared namespace is not configured")
			return
		}
		writeError(w, http.StatusInternalServerError, "Could not load shared namespace")
		return
	}
	canSeeAll := canWriteSharedNamespace(claims)
	accept := func(event realtimeEvent) (realtimeEvent, bool) {
		return shapeSharedStreamEvent(event, namespace.ID, canSeeAll)
	}
	app.streamRealtime(w, r, accept)
}

// shapeSharedStreamEvent scopes an event to exactly what a shared-namespace
// viewer may see. A privileged writer sees everything; a non-privileged viewer
// only gets authenticated/public records, and an update that pushes a record out
// of view is rewritten to `removed` so the client drops it instead of going
// stale. A private delete is dropped entirely (it was never visible to them).
func shapeSharedStreamEvent(event realtimeEvent, namespaceID bson.ObjectID, canSeeAll bool) (realtimeEvent, bool) {
	if event.NamespaceID != namespaceID {
		return realtimeEvent{}, false
	}
	if canSeeAll {
		return event, true
	}
	if event.Visibility == authenticatedVisibility || event.Visibility == publicVisibility {
		return event, true
	}
	if event.Kind == "removed" {
		return realtimeEvent{}, false
	}
	hidden := event
	hidden.Kind = "removed"
	return hidden, true
}

// realtimeReady short-circuits a stream request with 503 when realtime is off,
// so a client can fail fast and fall back to polling.
func (app *application) realtimeReady(w http.ResponseWriter, r *http.Request) bool {
	if app.realtime == nil || !app.realtimeEnabled(r.Context()) {
		writeError(w, http.StatusServiceUnavailable, "Realtime streaming is not enabled for this deployment")
		return false
	}
	return true
}

// streamRealtime runs the SSE loop for one connection: it registers the scoped
// subscriber, writes each event as it arrives, and heartbeats to keep the
// connection open. It returns when the client disconnects or the hub stops.
func (app *application) streamRealtime(w http.ResponseWriter, r *http.Request, accept func(realtimeEvent) (realtimeEvent, bool)) {
	controller := http.NewResponseController(w)
	// SSE connections are long-lived; clear this connection's write deadline so
	// the server's 30s WriteTimeout never severs an otherwise healthy stream.
	_ = controller.SetWriteDeadline(time.Time{})

	subscriber := &realtimeSubscriber{events: make(chan realtimeEvent, realtimeSubscriberBuffer), accept: accept}
	app.realtime.add(subscriber)
	defer app.realtime.remove(subscriber)

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write([]byte(": connected\n\n")); err != nil {
		return
	}
	_ = controller.Flush()

	heartbeat := time.NewTicker(realtimeHeartbeat)
	defer heartbeat.Stop()
	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case <-app.realtime.stop:
			return
		case event := <-subscriber.events:
			payload, err := json.Marshal(event)
			if err != nil {
				continue
			}
			if _, err := w.Write([]byte("event: " + event.Kind + "\ndata: " + string(payload) + "\n\n")); err != nil {
				return
			}
			if err := controller.Flush(); err != nil {
				return
			}
		case <-heartbeat.C:
			if _, err := w.Write([]byte(": ping\n\n")); err != nil {
				return
			}
			if err := controller.Flush(); err != nil {
				return
			}
		}
	}
}
