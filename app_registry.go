package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"go.mongodb.org/mongo-driver/v2/mongo/writeconcern"
	"golang.org/x/crypto/bcrypt"
)

const appsCollectionName = "_m_stash_apps"

const (
	publishableKeyPrefix = "pk_"
	secretKeyPrefix      = "sk_"
	appKeyHeader         = "X-M-Stash-App"
)

const appContextKey contextKey = "app-record"
const appPreflightContextKey contextKey = "app-preflight"

// AppRecord is one tenant: an isolated application sharing the deployment.
type AppRecord struct {
	ID             bson.ObjectID `bson:"_id,omitempty" json:"id"`
	OwnerID        bson.ObjectID `bson:"ownerId,omitempty" json:"-"`
	Slug           string        `bson:"slug" json:"slug"`
	DisplayName    string        `bson:"displayName" json:"displayName"`
	PublishableKey string        `bson:"publishableKey" json:"publishableKey"`
	SecretKeyHash  string        `bson:"secretKeyHash" json:"-"`
	AllowedOrigins []string      `bson:"allowedOrigins,omitempty" json:"allowedOrigins,omitempty"`
	Active         bool          `bson:"active" json:"active"`
	// Sandbox marks an ephemeral vibe-lab tenant. It carries tighter quotas and is
	// purged, with all of its data, once ExpiresAt passes.
	Sandbox   bool       `bson:"sandbox,omitempty" json:"sandbox,omitempty"`
	ExpiresAt *time.Time `bson:"expiresAt,omitempty" json:"expiresAt,omitempty"`
	// Limits bounds this app's stored data. A nil pointer means the app uses the
	// default for its state: sandbox quotas for a sandbox, unbounded otherwise.
	Limits *AppLimits `bson:"limits,omitempty" json:"limits,omitempty"`
	// ClaimTokenHash is the SHA-256 of a sandbox's single-use claim token. It
	// authorises turning the sandbox into an owned live app and is cleared on claim.
	ClaimTokenHash string     `bson:"claimTokenHash,omitempty" json:"-"`
	ClaimedAt      *time.Time `bson:"claimedAt,omitempty" json:"claimedAt,omitempty"`
	// Vibe is the spec a vibe-lab app was generated from. It rides along on claim,
	// so the app keeps its starter, agent skill, and lineage after the share expires.
	Vibe *appVibe `bson:"vibe,omitempty" json:"vibe,omitempty"`
	// MongoURI is the owner's BYO Atlas connection string, encrypted at rest with
	// AES-GCM; it is never serialized to any API. MongoHost and MongoVerifiedAt are
	// the non-secret display hints the console shows. When MongoURI is set the app
	// has "graduated" and its own cluster is reachable for export/migration.
	MongoURI        string     `bson:"mongoUri,omitempty" json:"-"`
	MongoHost       string     `bson:"mongoHost,omitempty" json:"mongoHost,omitempty"`
	MongoVerifiedAt *time.Time `bson:"mongoVerifiedAt,omitempty" json:"mongoVerifiedAt,omitempty"`
	CreatedAt       time.Time  `bson:"createdAt" json:"createdAt"`
	UpdatedAt       time.Time  `bson:"updatedAt" json:"updatedAt"`
}

// expired reports whether a sandbox tenant has passed its lifetime. Non-sandbox
// apps never expire.
func (record *AppRecord) expired(now time.Time) bool {
	return record.Sandbox && record.ExpiresAt != nil && now.After(*record.ExpiresAt)
}

func withApp(ctx context.Context, record *AppRecord) context.Context {
	return context.WithValue(ctx, appContextKey, record)
}

func appFromContext(ctx context.Context) (*AppRecord, bool) {
	record, ok := ctx.Value(appContextKey).(*AppRecord)
	return record, ok
}

func appIDFromContext(ctx context.Context) (bson.ObjectID, bool) {
	record, ok := appFromContext(ctx)
	if !ok {
		return bson.NilObjectID, false
	}
	return record.ID, true
}

func appIDHexFromContext(ctx context.Context) string {
	if appID, ok := appIDFromContext(ctx); ok {
		return appID.Hex()
	}
	return ""
}

func generateAppKey(prefix string) (string, error) {
	buffer := make([]byte, 24)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return prefix + base64.RawURLEncoding.EncodeToString(buffer), nil
}

func ensureAppIndexes(ctx context.Context, database *mongo.Database) error {
	_, err := database.Collection(appsCollectionName).Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.D{{Key: "publishableKey", Value: 1}}, Options: options.Index().SetUnique(true)},
		{Keys: bson.D{{Key: "slug", Value: 1}}, Options: options.Index().SetUnique(true)},
		{Keys: bson.D{{Key: "ownerId", Value: 1}, {Key: "createdAt", Value: -1}}},
	})
	return err
}

// defaultAppCacheMaxEntries bounds how many publishable keys the cache holds, so
// a burst of short-lived sandbox keys can never grow it without limit between
// restarts. Past the cap, put sweeps expired entries first, then evicts the
// soonest-to-expire entry to make room.
const defaultAppCacheMaxEntries = 2048

// appKeyCache memoizes publishable-key lookups so hot paths avoid a Mongo round trip per request.
type appKeyCache struct {
	mu         sync.Mutex
	entries    map[string]appCacheEntry
	ttl        time.Duration
	maxEntries int
}

type appCacheEntry struct {
	record    *AppRecord
	expiresAt time.Time
}

func newAppKeyCache(ttl time.Duration) *appKeyCache {
	return newAppKeyCacheWithCap(ttl, defaultAppCacheMaxEntries)
}

func newAppKeyCacheWithCap(ttl time.Duration, maxEntries int) *appKeyCache {
	if maxEntries < 1 {
		maxEntries = defaultAppCacheMaxEntries
	}
	return &appKeyCache{entries: make(map[string]appCacheEntry), ttl: ttl, maxEntries: maxEntries}
}

func (cache *appKeyCache) get(key string) (*AppRecord, bool) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	entry, ok := cache.entries[key]
	if !ok {
		return nil, false
	}
	// Evict a stale hit so an expired key never lingers past its TTL.
	if time.Now().After(entry.expiresAt) {
		delete(cache.entries, key)
		return nil, false
	}
	return entry.record, true
}

func (cache *appKeyCache) put(key string, record *AppRecord) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	now := time.Now()
	if _, exists := cache.entries[key]; !exists && len(cache.entries) >= cache.maxEntries {
		cache.sweepExpiredLocked(now)
		if len(cache.entries) >= cache.maxEntries {
			cache.evictSoonestLocked()
		}
	}
	cache.entries[key] = appCacheEntry{record: record, expiresAt: now.Add(cache.ttl)}
}

// delete evicts a memoized app so a key rotation or origin change takes effect
// immediately instead of after the cache TTL.
func (cache *appKeyCache) delete(key string) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	delete(cache.entries, key)
}

// sweepExpired removes every entry past its cache TTL or whose sandbox has
// expired. The sandbox sweeper calls it so idle deployments also reclaim stale
// keys without waiting for the next put at capacity.
func (cache *appKeyCache) sweepExpired(now time.Time) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.sweepExpiredLocked(now)
}

func (cache *appKeyCache) sweepExpiredLocked(now time.Time) {
	for key, entry := range cache.entries {
		if now.After(entry.expiresAt) || entry.record.expired(now) {
			delete(cache.entries, key)
		}
	}
}

// evictSoonestLocked drops the entry with the earliest expiry, making room when
// the cache is full of still-live entries.
func (cache *appKeyCache) evictSoonestLocked() {
	var oldestKey string
	var oldest time.Time
	for key, entry := range cache.entries {
		if oldestKey == "" || entry.expiresAt.Before(oldest) {
			oldestKey = key
			oldest = entry.expiresAt
		}
	}
	if oldestKey != "" {
		delete(cache.entries, oldestKey)
	}
}

func (app *application) lookupApp(ctx context.Context, publishableKey string) (*AppRecord, error) {
	if record, ok := app.appCache.get(publishableKey); ok {
		if record.expired(time.Now().UTC()) {
			app.appCache.delete(publishableKey)
			return nil, mongo.ErrNoDocuments
		}
		return record, nil
	}
	var record AppRecord
	if err := app.database.Collection(appsCollectionName).FindOne(
		ctx,
		bson.M{"publishableKey": publishableKey, "active": true},
	).Decode(&record); err != nil {
		return nil, err
	}
	// An expired sandbox is unknown until the sweeper removes it, so its live demo
	// and starter stop working the moment the share link does.
	if record.expired(time.Now().UTC()) {
		return nil, mongo.ErrNoDocuments
	}
	app.appCache.put(publishableKey, &record)
	return &record, nil
}

// countActiveSandboxes bounds how many ephemeral tenants can exist at once.
func (app *application) countActiveSandboxes(ctx context.Context) (int64, error) {
	return app.database.Collection(appsCollectionName).CountDocuments(ctx, bson.M{
		"sandbox":   true,
		"active":    true,
		"expiresAt": bson.M{"$gt": time.Now().UTC()},
	})
}

// ensureDefaultApp resolves the publishable key the bundled UI ships with, so a
// fresh deployment works without any manual provisioning. An explicit UI_APP_KEY
// always wins; otherwise the default tenant is found-or-created on boot.
func (app *application) ensureDefaultApp(ctx context.Context) (string, error) {
	if key := strings.TrimSpace(app.config.UIAppKey); key != "" {
		return key, nil
	}

	slug := normalizeNamespaceSlug(app.config.DefaultAppSlug)
	if slug == "" {
		slug = "m-stash"
	}

	var existing AppRecord
	err := app.database.Collection(appsCollectionName).
		FindOne(ctx, bson.M{"slug": slug}).Decode(&existing)
	if err == nil {
		return existing.PublishableKey, nil
	}
	if !errors.Is(err, mongo.ErrNoDocuments) {
		return "", err
	}

	// Adopt any existing app rather than creating a duplicate tenant.
	err = app.database.Collection(appsCollectionName).FindOne(
		ctx,
		bson.M{"active": true},
		options.FindOne().SetSort(bson.D{{Key: "createdAt", Value: 1}}),
	).Decode(&existing)
	if err == nil {
		return existing.PublishableKey, nil
	}
	if !errors.Is(err, mongo.ErrNoDocuments) {
		return "", err
	}

	record, _, _, provisionErr := app.provisionApp(ctx, provisionAppInput{
		Slug:        slug,
		DisplayName: app.config.DefaultAppName,
	})
	if provisionErr != nil {
		// Another instance may have won the race; fall back to a lookup.
		if mongo.IsDuplicateKeyError(provisionErr) {
			if lookupErr := app.database.Collection(appsCollectionName).
				FindOne(ctx, bson.M{"slug": slug}).Decode(&existing); lookupErr == nil {
				return existing.PublishableKey, nil
			}
		}
		return "", provisionErr
	}
	return record.PublishableKey, nil
}

func appKeyFromRequest(r *http.Request) string {
	if key := strings.TrimSpace(r.Header.Get(appKeyHeader)); key != "" {
		return key
	}
	return strings.TrimSpace(r.URL.Query().Get("app"))
}

// resolveApp binds the request to its tenant from the publishable key before any app-scoped handler runs.
func (app *application) resolveApp(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key := appKeyFromRequest(r)
		if key == "" {
			if r.Method == http.MethodOptions {
				next(w, r.WithContext(context.WithValue(r.Context(), appPreflightContextKey, true)))
				return
			}
			writeError(w, http.StatusBadRequest, "Missing "+appKeyHeader+" application key")
			return
		}
		record, err := app.lookupApp(r.Context(), key)
		if err != nil {
			if errors.Is(err, mongo.ErrNoDocuments) {
				writeError(w, http.StatusUnauthorized, "Unknown application key")
				return
			}
			writeError(w, http.StatusServiceUnavailable, "Could not resolve application")
			return
		}
		next(w, r.WithContext(withApp(r.Context(), record)))
	}
}

func (app *application) requirePlatformToken(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !app.matchesPlatformToken(r.Header.Get("Authorization")) {
			writeError(w, http.StatusUnauthorized, "Invalid platform token")
			return
		}
		next(w, r)
	}
}

func (app *application) matchesPlatformToken(authorization string) bool {
	if app.config.PlatformToken == "" || !strings.HasPrefix(authorization, "Bearer ") {
		return false
	}
	token := strings.TrimPrefix(authorization, "Bearer ")
	return constantTimeStringEqual(token, app.config.PlatformToken)
}

func constantTimeStringEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// matchesAppSecret authenticates a backend caller's secret key against the resolved tenant.
func (app *application) matchesAppSecret(ctx context.Context, authorization string) bool {
	record, ok := appFromContext(ctx)
	if !ok || record.SecretKeyHash == "" || !strings.HasPrefix(authorization, "Bearer ") {
		return false
	}
	token := strings.TrimPrefix(authorization, "Bearer ")
	if !strings.HasPrefix(token, secretKeyPrefix) {
		return false
	}
	return bcrypt.CompareHashAndPassword([]byte(record.SecretKeyHash), []byte(token)) == nil
}

type provisionAppInput struct {
	Slug           string        `json:"slug"`
	DisplayName    string        `json:"displayName"`
	AdminEmail     string        `json:"adminEmail"`
	AdminPassword  string        `json:"adminPassword"`
	AllowedOrigins []string      `json:"allowedOrigins"`
	OwnerID        bson.ObjectID `json:"-"`
	Sandbox        bool          `json:"-"`
	ExpiresAt      *time.Time    `json:"-"`
	Limits         *AppLimits    `json:"-"`
	ClaimTokenHash string        `json:"-"`
	Vibe           *appVibe      `json:"-"`
}

func (input *provisionAppInput) normalizeAndValidate() error {
	input.Slug = normalizeNamespaceSlug(input.Slug)
	input.DisplayName = strings.TrimSpace(input.DisplayName)
	if err := validateNamespaceSlug(input.Slug); err != nil {
		return errors.New("slug must be a valid 3-32 character application identifier")
	}
	if input.DisplayName == "" {
		input.DisplayName = input.Slug
	}
	if len(input.DisplayName) > 80 {
		return errors.New("displayName must be 80 characters or fewer")
	}
	if (input.AdminEmail == "") != (input.AdminPassword == "") {
		return errors.New("adminEmail and adminPassword must be provided together")
	}
	if input.AdminEmail != "" {
		normalizedEmail, err := validateBootstrapAdminCredentials(input.AdminEmail, input.AdminPassword)
		if err != nil {
			return err
		}
		input.AdminEmail = normalizedEmail
	}
	cleanOrigins := make([]string, 0, len(input.AllowedOrigins))
	for _, origin := range input.AllowedOrigins {
		if trimmed := strings.TrimSpace(origin); trimmed != "" {
			cleanOrigins = append(cleanOrigins, trimmed)
		}
	}
	input.AllowedOrigins = cleanOrigins
	return nil
}

func (app *application) handleApps(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	var input provisionAppInput
	if !decodeJSONBody(w, r, &input, false) {
		return
	}
	if err := input.normalizeAndValidate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	record, secretKey, admin, err := app.provisionApp(r.Context(), input)
	if err != nil {
		if mongo.IsDuplicateKeyError(err) {
			writeError(w, http.StatusConflict, "An application with this slug already exists")
			return
		}
		app.logger.Error("application provisioning failed", "request_id", requestIDFromContext(r.Context()), "error", err)
		writeError(w, http.StatusInternalServerError, "Could not provision application")
		return
	}
	// The secret key is returned once, at creation time, and never stored in plaintext.
	writeJSON(w, http.StatusCreated, map[string]any{
		"data":      record,
		"secretKey": secretKey,
		"admin":     admin,
	})
}

func (app *application) provisionApp(ctx context.Context, input provisionAppInput) (AppRecord, string, *User, error) {
	if err := ctx.Err(); err != nil {
		return AppRecord{}, "", nil, err
	}
	publishableKey, err := generateAppKey(publishableKeyPrefix)
	if err != nil {
		return AppRecord{}, "", nil, err
	}
	secretKey, err := generateAppKey(secretKeyPrefix)
	if err != nil {
		return AppRecord{}, "", nil, err
	}
	secretHash, err := bcrypt.GenerateFromPassword([]byte(secretKey), bcryptCost)
	if err != nil {
		return AppRecord{}, "", nil, err
	}
	now := time.Now().UTC()
	record := AppRecord{
		ID:             bson.NewObjectID(),
		OwnerID:        input.OwnerID,
		Slug:           input.Slug,
		DisplayName:    input.DisplayName,
		PublishableKey: publishableKey,
		SecretKeyHash:  string(secretHash),
		AllowedOrigins: input.AllowedOrigins,
		Active:         true,
		Sandbox:        input.Sandbox,
		ExpiresAt:      input.ExpiresAt,
		Limits:         input.Limits,
		ClaimTokenHash: input.ClaimTokenHash,
		Vibe:           input.Vibe,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	var admin *User
	if input.AdminEmail != "" {
		if err := ctx.Err(); err != nil {
			return AppRecord{}, "", nil, err
		}
		passwordHash, err := bcrypt.GenerateFromPassword([]byte(input.AdminPassword), bcryptCost)
		if err != nil {
			return AppRecord{}, "", nil, err
		}
		admin = &User{
			ID:           bson.NewObjectID(),
			AppID:        record.ID,
			Email:        input.AdminEmail,
			PasswordHash: string(passwordHash),
			Role:         "admin",
			CreatedAt:    now,
		}
	}

	// Bound database work separately from the CPU cost of hashing credentials.
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	session, err := app.mongoClient.StartSession()
	if err != nil {
		return AppRecord{}, "", nil, err
	}
	defer session.EndSession(ctx)

	_, err = session.WithTransaction(ctx, func(transactionContext context.Context) (any, error) {
		if _, err := app.database.Collection(appsCollectionName).InsertOne(transactionContext, record); err != nil {
			return nil, err
		}
		sharedNamespace := newSharedNamespace(record.ID, now)
		if _, err := app.database.Collection(namespaceCollectionName).InsertOne(transactionContext, sharedNamespace); err != nil {
			return nil, err
		}
		if admin != nil {
			if _, err := app.database.Collection("_users").InsertOne(transactionContext, admin); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}, options.Transaction().SetWriteConcern(writeconcern.Majority()))
	if err != nil {
		return AppRecord{}, "", nil, err
	}
	return record, secretKey, admin, nil
}
