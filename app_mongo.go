package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

// tenantExportCollections are the owner-owned collections included in an app's
// portable export and in a graduate-to-Atlas migration. Secrets (users, webhook
// signing keys, the outbox) are deliberately excluded.
var tenantExportCollections = []string{
	namespaceCollectionName,
	resourceCollectionName,
	namespaceMembershipCollection,
	reactionsCollectionName,
}

// maxTenantMigrateDocs bounds a single graduate-to-Atlas migration so a runaway
// copy can never block a request indefinitely; free-tier record caps keep real
// tenants well under this.
const maxTenantMigrateDocs = 100_000

// tenantEncryptionKey derives a stable 32-byte AES key from the deployment's
// JWT secret, so storing an encrypted BYO connection string needs no new env or
// key-management infrastructure. The label domain-separates it from JWT signing.
func (app *application) tenantEncryptionKey() [32]byte {
	return sha256.Sum256([]byte(app.config.JWTSecret + "|m-stash-tenant-uri-v1"))
}

func (app *application) encryptTenantURI(plaintext string) (string, error) {
	key := app.tenantEncryptionKey()
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (app *application) decryptTenantURI(encoded string) (string, error) {
	key := app.tenantEncryptionKey()
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(raw) < gcm.NonceSize() {
		return "", errors.New("tenant URI ciphertext is too short")
	}
	nonce, ciphertext := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	plaintext, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return "", err
	}
	return string(plaintext), nil
}

// mongoURIHost extracts the host portion of a connection string for display,
// dropping any credentials. Best-effort; returns "" when it cannot parse.
func mongoURIHost(uri string) string {
	rest := uri
	if index := strings.Index(rest, "://"); index >= 0 {
		rest = rest[index+3:]
	}
	if index := strings.LastIndex(rest, "@"); index >= 0 {
		rest = rest[index+1:]
	}
	if index := strings.IndexAny(rest, "/?"); index >= 0 {
		rest = rest[:index]
	}
	return rest
}

// mongoURIDatabase extracts the default database from a connection string,
// falling back to the deployment database when the URI names none.
func mongoURIDatabase(uri, fallback string) string {
	rest := uri
	if index := strings.Index(rest, "://"); index >= 0 {
		rest = rest[index+3:]
	}
	slash := strings.Index(rest, "/")
	if slash < 0 {
		return fallback
	}
	rest = rest[slash+1:]
	if index := strings.IndexAny(rest, "?"); index >= 0 {
		rest = rest[:index]
	}
	if rest = strings.TrimSpace(rest); rest != "" {
		return rest
	}
	return fallback
}

// validTenantURI reports whether a string is a plausible MongoDB connection URI.
func validTenantURI(uri string) bool {
	return strings.HasPrefix(uri, "mongodb://") || strings.HasPrefix(uri, "mongodb+srv://")
}

// tenantClient is one pooled connection to a tenant's BYO cluster.
type tenantClient struct {
	client   *mongo.Client
	database *mongo.Database
}

// tenantClientCache memoizes one pooled *mongo.Client per app that has graduated
// to its own Atlas cluster, so repeated exports/migrations reuse a connection
// pool instead of dialing every time. It is evicted when the app's URI changes.
type tenantClientCache struct {
	mu      sync.Mutex
	clients map[string]*tenantClient
}

func newTenantClientCache() *tenantClientCache {
	return &tenantClientCache{clients: make(map[string]*tenantClient)}
}

func (cache *tenantClientCache) resolve(ctx context.Context, appIDHex, uri, fallbackDB string) (*mongo.Database, error) {
	cache.mu.Lock()
	if existing, ok := cache.clients[appIDHex]; ok {
		cache.mu.Unlock()
		return existing.database, nil
	}
	cache.mu.Unlock()

	client, err := mongo.Connect(options.Client().ApplyURI(uri).
		SetServerSelectionTimeout(8 * time.Second).
		SetConnectTimeout(8 * time.Second))
	if err != nil {
		return nil, err
	}
	pingCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if err := client.Ping(pingCtx, nil); err != nil {
		_ = client.Disconnect(context.Background())
		return nil, err
	}
	database := client.Database(mongoURIDatabase(uri, fallbackDB))

	cache.mu.Lock()
	if existing, ok := cache.clients[appIDHex]; ok {
		cache.mu.Unlock()
		_ = client.Disconnect(context.Background())
		return existing.database, nil
	}
	cache.clients[appIDHex] = &tenantClient{client: client, database: database}
	cache.mu.Unlock()
	return database, nil
}

func (cache *tenantClientCache) evict(appIDHex string) {
	cache.mu.Lock()
	entry, ok := cache.clients[appIDHex]
	delete(cache.clients, appIDHex)
	cache.mu.Unlock()
	if ok {
		go func() { _ = entry.client.Disconnect(context.Background()) }()
	}
}

func (cache *tenantClientCache) closeAll(ctx context.Context) {
	cache.mu.Lock()
	entries := make([]*tenantClient, 0, len(cache.clients))
	for key, entry := range cache.clients {
		entries = append(entries, entry)
		delete(cache.clients, key)
	}
	cache.mu.Unlock()
	for _, entry := range entries {
		_ = entry.client.Disconnect(ctx)
	}
}

// tenantDatabase returns the database that should hold a tenant's data: its own
// graduated Atlas cluster when a verified BYO URI is set, otherwise the shared
// deployment database. The bool reports whether a BYO cluster was used. This is
// the seam a future data-plane cutover would build on; today it backs export and
// migration without disturbing the live request path.
func (app *application) tenantDatabase(ctx context.Context, record *AppRecord) (*mongo.Database, bool, error) {
	if record.MongoURI == "" {
		return app.database, false, nil
	}
	uri, err := app.decryptTenantURI(record.MongoURI)
	if err != nil {
		return nil, false, err
	}
	database, err := app.tenantClients.resolve(ctx, record.ID.Hex(), uri, app.config.Database)
	if err != nil {
		return nil, false, err
	}
	return database, true, nil
}

// builderAppMongo manages an owned app's BYO Atlas connection: GET returns the
// (non-secret) status, PUT verifies and stores an encrypted URI, DELETE clears
// it. The plaintext URI is never persisted or echoed back.
func (app *application) builderAppMongo(w http.ResponseWriter, r *http.Request, ownerID, appID bson.ObjectID) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	record, err := app.ownedApp(ctx, ownerID, appID)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeError(w, http.StatusNotFound, "Application not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Could not load application")
		return
	}

	switch r.Method {
	case http.MethodGet:
		app.writeMongoStatus(w, record)
	case http.MethodPut:
		var input struct {
			URI string `json:"uri"`
		}
		if !decodeJSONBody(w, r, &input, false) {
			return
		}
		uri := strings.TrimSpace(input.URI)
		if !validTenantURI(uri) {
			writeError(w, http.StatusBadRequest, "uri must be a mongodb:// or mongodb+srv:// connection string")
			return
		}
		if err := app.verifyTenantURI(ctx, uri); err != nil {
			app.logger.Warn("tenant Atlas verification failed", "app", appID.Hex(), "error", err)
			writeError(w, http.StatusBadGateway, "Could not connect to that cluster with the provided connection string")
			return
		}
		encrypted, err := app.encryptTenantURI(uri)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "Could not secure the connection string")
			return
		}
		now := time.Now().UTC()
		var updated AppRecord
		if err := app.database.Collection(appsCollectionName).FindOneAndUpdate(
			ctx,
			bson.M{"_id": appID, "ownerId": ownerID},
			bson.M{"$set": bson.M{"mongoUri": encrypted, "mongoHost": mongoURIHost(uri), "mongoVerifiedAt": now, "updatedAt": now}},
			options.FindOneAndUpdate().SetReturnDocument(options.After),
		).Decode(&updated); err != nil {
			writeError(w, http.StatusInternalServerError, "Could not save the connection string")
			return
		}
		app.appCache.delete(updated.PublishableKey)
		app.tenantClients.evict(appID.Hex())
		app.writeMongoStatus(w, updated)
	case http.MethodDelete:
		now := time.Now().UTC()
		var updated AppRecord
		if err := app.database.Collection(appsCollectionName).FindOneAndUpdate(
			ctx,
			bson.M{"_id": appID, "ownerId": ownerID},
			bson.M{"$unset": bson.M{"mongoUri": "", "mongoHost": "", "mongoVerifiedAt": ""}, "$set": bson.M{"updatedAt": now}},
			options.FindOneAndUpdate().SetReturnDocument(options.After),
		).Decode(&updated); err != nil {
			writeError(w, http.StatusInternalServerError, "Could not clear the connection string")
			return
		}
		app.appCache.delete(updated.PublishableKey)
		app.tenantClients.evict(appID.Hex())
		app.writeMongoStatus(w, updated)
	default:
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
	}
}

func (app *application) writeMongoStatus(w http.ResponseWriter, record AppRecord) {
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{
		"configured": record.MongoURI != "",
		"host":       record.MongoHost,
		"verifiedAt": record.MongoVerifiedAt,
		"database":   app.config.Database,
	}})
}

// verifyTenantURI dials a throwaway client to confirm the URI is reachable before
// it is ever stored, so a bad string is rejected at set time, not at use time.
func (app *application) verifyTenantURI(ctx context.Context, uri string) error {
	client, err := mongo.Connect(options.Client().ApplyURI(uri).
		SetServerSelectionTimeout(8 * time.Second).
		SetConnectTimeout(8 * time.Second))
	if err != nil {
		return err
	}
	defer func() { _ = client.Disconnect(context.Background()) }()
	pingCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	return client.Ping(pingCtx, nil)
}

// builderAppMongoMigrate copies the app's owned collections into its graduated
// Atlas cluster, upserting by _id so it is safe to re-run. It is the concrete
// "funnel into Atlas": the owner's data lands in their own cluster, ready to cut
// over to. The shared deployment copy is left intact.
func (app *application) builderAppMongoMigrate(w http.ResponseWriter, r *http.Request, ownerID, appID bson.ObjectID) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	record, err := app.ownedApp(ctx, ownerID, appID)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeError(w, http.StatusNotFound, "Application not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Could not load application")
		return
	}
	if record.MongoURI == "" {
		writeError(w, http.StatusBadRequest, "Connect an Atlas cluster first")
		return
	}
	target, byo, err := app.tenantDatabase(ctx, &record)
	if err != nil || !byo {
		writeError(w, http.StatusBadGateway, "Could not connect to the Atlas cluster")
		return
	}

	copied := map[string]int64{}
	total := 0
	for _, collection := range tenantExportCollections {
		count, err := app.copyTenantCollection(ctx, target, appID, collection, &total)
		if err != nil {
			app.logger.Warn("tenant migration failed", "app", appID.Hex(), "collection", collection, "error", err)
			writeError(w, http.StatusBadGateway, "Migration failed while copying "+collection)
			return
		}
		copied[collection] = count
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"copied": copied, "database": target.Name()}})
}

// copyTenantCollection streams one app-scoped collection into the target
// database, upserting each document by _id. total enforces the global doc cap.
func (app *application) copyTenantCollection(ctx context.Context, target *mongo.Database, appID bson.ObjectID, collection string, total *int) (int64, error) {
	cursor, err := app.database.Collection(collection).Find(ctx, bson.M{"appId": appID})
	if err != nil {
		return 0, err
	}
	defer cursor.Close(ctx)
	var copied int64
	for cursor.Next(ctx) {
		if *total >= maxTenantMigrateDocs {
			return copied, errors.New("migration exceeded the document limit")
		}
		var document bson.M
		if err := cursor.Decode(&document); err != nil {
			return copied, err
		}
		id, ok := document["_id"]
		if !ok {
			continue
		}
		if _, err := target.Collection(collection).ReplaceOne(ctx, bson.M{"_id": id}, document, options.Replace().SetUpsert(true)); err != nil {
			return copied, err
		}
		copied++
		*total++
	}
	return copied, cursor.Err()
}

// builderAppExport streams the app's owned data as a self-describing JSONL bundle
// (one {"collection","document"} object per line, documents in canonical MongoDB
// Extended JSON so they re-import cleanly). It is the owner's portable copy of
// their data — proof there is no lock-in.
func (app *application) builderAppExport(w http.ResponseWriter, r *http.Request, ownerID, appID bson.ObjectID) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 120*time.Second)
	defer cancel()
	record, err := app.ownedApp(ctx, ownerID, appID)
	if err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeError(w, http.StatusNotFound, "Application not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "Could not load application")
		return
	}

	controller := http.NewResponseController(w)
	_ = controller.SetWriteDeadline(time.Time{})
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Content-Disposition", "attachment; filename=\""+record.Slug+"-export.jsonl\"")
	w.WriteHeader(http.StatusOK)

	for _, collection := range tenantExportCollections {
		if err := app.exportTenantCollection(ctx, w, appID, collection); err != nil {
			// Headers are already sent; a trailing error line is the only signal we
			// can give, and the client sees a truncated (invalid-tail) bundle.
			_, _ = io.WriteString(w, "{\"error\":\"export interrupted\"}\n")
			app.logger.Warn("tenant export failed", "app", appID.Hex(), "collection", collection, "error", err)
			return
		}
		_ = controller.Flush()
	}
}

func (app *application) exportTenantCollection(ctx context.Context, w io.Writer, appID bson.ObjectID, collection string) error {
	cursor, err := app.database.Collection(collection).Find(ctx, bson.M{"appId": appID})
	if err != nil {
		return err
	}
	defer cursor.Close(ctx)
	collectionJSON, _ := json.Marshal(collection)
	for cursor.Next(ctx) {
		document, err := bson.MarshalExtJSON(cursor.Current, true, false)
		if err != nil {
			return err
		}
		if _, err := w.Write([]byte("{\"collection\":")); err != nil {
			return err
		}
		if _, err := w.Write(collectionJSON); err != nil {
			return err
		}
		if _, err := w.Write([]byte(",\"document\":")); err != nil {
			return err
		}
		if _, err := w.Write(document); err != nil {
			return err
		}
		if _, err := w.Write([]byte("}\n")); err != nil {
			return err
		}
	}
	return cursor.Err()
}
