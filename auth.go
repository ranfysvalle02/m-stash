package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/mail"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"golang.org/x/crypto/bcrypt"
)

const bcryptCost = 12

// dummyPasswordHash makes a failed login against a password-less (OAuth-only)
// account cost the same bcrypt work as a real password check, so response
// timing can't reveal which accounts have no password. Computed once at startup.
var dummyPasswordHash = mustGenerateDummyPasswordHash()

func mustGenerateDummyPasswordHash() []byte {
	hash, err := bcrypt.GenerateFromPassword([]byte("m-stash-oauth-placeholder"), bcryptCost)
	if err != nil {
		// A bcrypt failure here is effectively impossible; fall back to a
		// well-formed hash constant so comparisons still run (and reject).
		return []byte("$2a$12$" + strings.Repeat("x", 53))
	}
	return hash
}

const sharedServiceRole = "service"

type Claims struct {
	UID   string `json:"uid"`
	Email string `json:"email"`
	Role  string `json:"role"`
	AppID string `json:"appId"`
	jwt.RegisteredClaims
}

type User struct {
	ID    bson.ObjectID `bson:"_id,omitempty" json:"id"`
	AppID bson.ObjectID `bson:"appId" json:"-"`
	Email string        `bson:"email" json:"email"`
	// PasswordHash is empty for OAuth-only accounts, which can never satisfy a
	// password login. omitempty keeps password-less users out of the stored field.
	PasswordHash string `bson:"password,omitempty" json:"-"`
	Role         string `bson:"role" json:"role"`
	// Plan applies to builder (control-plane) accounts: "free" for self-serve
	// signups, empty for platform-provisioned builders which are unbounded.
	Plan            string     `bson:"plan,omitempty" json:"plan,omitempty"`
	EmailVerified   bool       `bson:"emailVerified,omitempty" json:"emailVerified"`
	EmailVerifiedAt *time.Time `bson:"emailVerifiedAt,omitempty" json:"emailVerifiedAt,omitempty"`
	CreatedAt       time.Time  `bson:"createdAt" json:"createdAt"`
	// CredentialsChangedAt is stamped when someone else resets this account's
	// login; privileged tokens issued before it stop working.
	CredentialsChangedAt *time.Time `bson:"credentialsChangedAt,omitempty" json:"-"`
}

func normalizeEmail(email string) string {
	return strings.ToLower(strings.TrimSpace(email))
}

func validateEmailOnly(email string) error {
	if len(email) == 0 || len(email) > 254 {
		return errors.New("a valid email is required")
	}
	parsedEmail, err := mail.ParseAddress(email)
	if err != nil || parsedEmail.Address != email {
		return errors.New("a valid email is required")
	}
	return nil
}

func validatePasswordOnly(password string) error {
	if len(password) < 12 || len(password) > 72 {
		return errors.New("password must be between 12 and 72 characters")
	}
	return nil
}

func validateSignUpCredentials(email, password string) error {
	if err := validateEmailOnly(email); err != nil {
		return err
	}
	return validatePasswordOnly(password)
}

// authFailure is a rejected request credential and the HTTP status to report.
type authFailure struct {
	status  int
	message string
}

// errNoCredentials means the request carried neither a bearer token nor a
// session cookie, so callers with an anonymous fallback can tell it apart from
// a credential that was present but invalid.
var errNoCredentials = &authFailure{http.StatusUnauthorized, "Missing or invalid Authorization header"}

// claimsFromRequest validates the request's bearer token or session cookie:
// signature, issuer, audience, app binding, privileged-token freshness, and
// CSRF for cookie-authenticated writes.
func (app *application) claimsFromRequest(r *http.Request) (*Claims, authenticationSource, *authFailure) {
	authorization := r.Header.Get("Authorization")
	tokenString := ""
	source := bearerAuthentication
	if authorization != "" {
		if !strings.HasPrefix(authorization, "Bearer ") {
			return nil, "", errNoCredentials
		}
		tokenString = strings.TrimPrefix(authorization, "Bearer ")
	} else {
		accessCookie, err := r.Cookie(accessCookieName)
		if err != nil {
			return nil, "", errNoCredentials
		}
		tokenString = accessCookie.Value
		source = cookieAuthentication
	}

	claims := &Claims{}
	token, err := jwt.ParseWithClaims(tokenString, claims, func(token *jwt.Token) (any, error) {
		if token.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("unexpected signing method %q", token.Method.Alg())
		}
		return []byte(app.config.JWTSecret), nil
	},
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
		jwt.WithIssuer(app.config.JWTIssuer),
		jwt.WithAudience(app.config.JWTAudience),
		jwt.WithLeeway(30*time.Second),
	)

	if err != nil || !token.Valid || claims.UID == "" || claims.Subject != claims.UID {
		return nil, "", &authFailure{http.StatusForbidden, "Invalid or expired token"}
	}
	if appID, ok := appIDFromContext(r.Context()); ok && claims.AppID != appID.Hex() {
		return nil, "", &authFailure{http.StatusForbidden, "Token does not belong to this application"}
	}
	if current, checkErr := app.tokenCurrent(r.Context(), claims); checkErr != nil {
		return nil, "", &authFailure{http.StatusServiceUnavailable, "Could not verify session"}
	} else if !current {
		return nil, "", &authFailure{http.StatusForbidden, "Invalid or expired token"}
	}
	if source == cookieAuthentication && requiresCSRFProtection(r.Method) && !validCSRFToken(r) {
		return nil, "", &authFailure{http.StatusForbidden, "Missing or invalid CSRF token"}
	}
	return claims, source, nil
}

func (app *application) authenticate(next func(w http.ResponseWriter, r *http.Request, claims *Claims)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		claims, source, failure := app.claimsFromRequest(r)
		if failure != nil {
			writeError(w, failure.status, failure.message)
			return
		}
		next(w, r.WithContext(withAuthenticationSource(r.Context(), source)), claims)
	}
}

func (app *application) authenticateSharedResource(next func(w http.ResponseWriter, r *http.Request, claims *Claims)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if app.matchesAppSecret(r.Context(), r.Header.Get("Authorization")) {
			// PATCH is the atomic increment; like PUT it is a shared mutation, and
			// without it a server could never maintain a shared counter.
			if r.Method != http.MethodPost && r.Method != http.MethodPut && r.Method != http.MethodPatch && r.Method != http.MethodDelete {
				writeError(w, http.StatusForbidden, "Service credentials are limited to shared resource mutations")
				return
			}
			appID := ""
			if record, ok := appFromContext(r.Context()); ok {
				appID = record.ID.Hex()
			}
			next(w, r.WithContext(withAuthenticationSource(r.Context(), bearerAuthentication)), &Claims{UID: bson.NilObjectID.Hex(), Role: sharedServiceRole, AppID: appID})
			return
		}
		app.authenticate(next)(w, r)
	}
}

func (app *application) handleSignUp(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}

	var request struct {
		Email    string `json:"email"`
		Password string `json:"password"`
		Username string `json:"username"`
	}
	if !decodeJSONBody(w, r, &request, false) {
		return
	}
	request.Email = normalizeEmail(request.Email)
	request.Username = normalizeNamespaceSlug(request.Username)
	if err := validateSignUpCredentials(request.Email, request.Password); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := validateNamespaceSlug(request.Username); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	record, ok := appFromContext(ctx)
	if !ok {
		writeError(w, http.StatusBadRequest, "Missing application context")
		return
	}
	appID := record.ID

	// Apps with a bounded plan (sandboxes, free tier) cap their user count so a
	// public signup route can't be turned into an account factory on the shared
	// deployment. A zero limit means unbounded.
	if limit := effectiveLimits(record).MaxUsers; limit > 0 {
		count, countErr := app.database.Collection("_users").CountDocuments(ctx, bson.M{"appId": appID})
		if countErr != nil {
			writeError(w, http.StatusServiceUnavailable, "Could not create user")
			return
		}
		if count >= int64(limit) {
			if record.Sandbox {
				writeError(w, http.StatusTooManyRequests, "This sandbox is full. Start a fresh vibe to try again.")
			} else {
				writeError(w, http.StatusTooManyRequests, "This app reached its plan limit for user accounts.")
			}
			return
		}
	}

	passwordHash, err := bcrypt.GenerateFromPassword([]byte(request.Password), bcryptCost)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Error hashing password")
		return
	}
	now := time.Now().UTC()
	user := User{
		ID:           bson.NewObjectID(),
		AppID:        appID,
		Email:        request.Email,
		PasswordHash: string(passwordHash),
		Role:         "user",
		CreatedAt:    now,
	}
	namespace := newPersonalNamespace(appID, user.ID, request.Username, now)
	// A sandbox customer is throwaway, so skip the seeded public welcome record.
	if err := app.createAccountWithPersonalNamespace(ctx, user, namespace, !record.Sandbox); err != nil {
		if mongo.IsDuplicateKeyError(err) {
			code, lookupErr := app.signupConflictCode(ctx, appID, request.Email, request.Username)
			if lookupErr != nil {
				writeError(w, http.StatusServiceUnavailable, "Could not check account availability")
				return
			}
			writeJSON(w, http.StatusConflict, map[string]string{"error": "Email or username is already claimed", "code": code})
			return
		}
		writeError(w, http.StatusInternalServerError, "Failed to create user")
		return
	}

	token, err := app.generateJWT(user.ID.Hex(), user.Email, user.Role, user.AppID.Hex())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to generate token")
		return
	}
	if err := app.issueBrowserSession(ctx, w, user, bson.NilObjectID); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to create browser session")
		return
	}
	// Sandbox members are throwaway accounts on anonymous tenants; never mail them.
	if !record.Sandbox {
		app.queueSignupVerification(r, appEmailScope(record), user)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"token": token, "user": user, "namespace": namespace})
}

func (app *application) signupConflictCode(ctx context.Context, appID bson.ObjectID, email, username string) (string, error) {
	err := app.database.Collection("_users").FindOne(ctx, bson.M{"appId": appID, "email": email}).Err()
	if err == nil {
		return "email_taken", nil
	}
	if !errors.Is(err, mongo.ErrNoDocuments) {
		return "", err
	}
	err = app.database.Collection(namespaceCollectionName).FindOne(ctx, bson.M{"appId": appID, "slug": username}).Err()
	if err == nil {
		return "username_taken", nil
	}
	if !errors.Is(err, mongo.ErrNoDocuments) {
		return "", err
	}
	return "account_conflict", nil
}

func (app *application) handleLogin(w http.ResponseWriter, r *http.Request) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}

	var request struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if !decodeJSONBody(w, r, &request, false) {
		return
	}
	request.Email = normalizeEmail(request.Email)

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	appID, ok := appIDFromContext(ctx)
	if !ok {
		writeError(w, http.StatusBadRequest, "Missing application context")
		return
	}
	var user User
	if err := app.database.Collection("_users").FindOne(ctx, bson.M{"appId": appID, "email": request.Email}).Decode(&user); err != nil {
		writeError(w, http.StatusUnauthorized, "Invalid email or password")
		return
	}
	if user.PasswordHash == "" {
		// OAuth-only account: it has no password to compare. Run a dummy bcrypt
		// comparison anyway so the response timing matches a real check and can't
		// be used to enumerate which accounts are password-less, then reject.
		_ = bcrypt.CompareHashAndPassword(dummyPasswordHash, []byte(request.Password))
		writeError(w, http.StatusUnauthorized, "Invalid email or password")
		return
	}
	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(request.Password)); err != nil {
		writeError(w, http.StatusUnauthorized, "Invalid email or password")
		return
	}

	token, err := app.generateJWT(user.ID.Hex(), user.Email, user.Role, user.AppID.Hex())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to generate token")
		return
	}
	if err := app.issueBrowserSession(ctx, w, user, bson.NilObjectID); err != nil {
		writeError(w, http.StatusInternalServerError, "Failed to create browser session")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "user": user})
}

func (app *application) handleTokenVerification(w http.ResponseWriter, r *http.Request, claims *Claims) {
	if !requireMethod(w, r, http.MethodGet) {
		return
	}
	emailVerified := false
	if app.database != nil {
		if userID, err := bson.ObjectIDFromHex(claims.UID); err == nil {
			ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
			defer cancel()
			var user struct {
				EmailVerified bool `bson:"emailVerified"`
			}
			if findErr := app.database.Collection("_users").FindOne(
				ctx,
				bson.M{"_id": userID},
				options.FindOne().SetProjection(bson.M{"emailVerified": 1}),
			).Decode(&user); findErr == nil {
				emailVerified = user.EmailVerified
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"active": true,
		"claims": map[string]any{
			"sub":           claims.Subject,
			"uid":           claims.UID,
			"appId":         claims.AppID,
			"email":         claims.Email,
			"role":          claims.Role,
			"emailVerified": emailVerified,
			"iss":           claims.Issuer,
			"aud":           claims.Audience,
			"jti":           claims.ID,
			"issuedAt":      claims.IssuedAt,
			"expiresAt":     claims.ExpiresAt,
		},
	})
}

// tokenCurrent re-checks a bearer token against its account. Tokens are
// stateless and live for days, so without this a reset password, a replaced
// owner, or a deleted user would keep working until expiry. A token is refused
// when its account is gone or its credentials changed after it was issued.
//
// Roles that can write data other people read (app admin, builder, operator)
// are read fresh on every request so they are cut off at once. Members go
// through a short per-instance cache: the replica that handles a reset or
// deletion evicts at once, and every other replica within accountStateTTL.
func (app *application) tokenCurrent(ctx context.Context, claims *Claims) (bool, error) {
	if app.database == nil {
		return true, nil
	}
	userID, err := bson.ObjectIDFromHex(claims.UID)
	if err != nil {
		return false, nil
	}
	cacheable := !isPrivilegedRole(claims.Role)
	now := time.Now()
	var generation uint64
	if cacheable {
		if state, ok := app.accountStates.get(userID, now); ok {
			return state.current(claims.IssuedAt), nil
		}
		generation = app.accountStates.generation()
	}
	var account struct {
		CredentialsChangedAt *time.Time `bson:"credentialsChangedAt"`
	}
	err = app.database.Collection("_users").FindOne(ctx, bson.M{"_id": userID},
		options.FindOne().SetProjection(bson.M{"credentialsChangedAt": 1})).Decode(&account)
	state := accountState{exists: true, credentialsChangedAt: account.CredentialsChangedAt}
	if errors.Is(err, mongo.ErrNoDocuments) {
		state = accountState{}
	} else if err != nil {
		// Fail closed: an unreachable database never lets a token through.
		return false, err
	}
	if cacheable {
		app.accountStates.put(userID, state, now, generation)
	}
	return state.current(claims.IssuedAt), nil
}

func isPrivilegedRole(role string) bool {
	return role == "admin" || role == builderRole || role == operatorRole
}

// accountStateTTL bounds how long another replica may honor a member token
// after its account is reset or deleted.
const (
	accountStateTTL        = 30 * time.Second
	accountStateMaxEntries = 50_000
)

// accountState is what tokenCurrent needs to know about an account.
type accountState struct {
	exists               bool
	credentialsChangedAt *time.Time
}

func (state accountState) current(iat *jwt.NumericDate) bool {
	return state.exists && tokenSurvivesReset(iat, state.credentialsChangedAt)
}

// accountStateCache memoizes accountState per user for member tokens. A nil
// cache is valid and caches nothing.
type accountStateCache struct {
	mu      sync.Mutex
	entries map[bson.ObjectID]cachedAccountState
	// evictions counts evict calls. A reader snapshots it before its database
	// read and put discards the result if any eviction happened meanwhile, so a
	// read that raced a reset or deletion can't restore the old state.
	evictions uint64
}

type cachedAccountState struct {
	state   accountState
	expires time.Time
}

func newAccountStateCache() *accountStateCache {
	return &accountStateCache{entries: map[bson.ObjectID]cachedAccountState{}}
}

func (cache *accountStateCache) get(userID bson.ObjectID, now time.Time) (accountState, bool) {
	if cache == nil {
		return accountState{}, false
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	entry, ok := cache.entries[userID]
	if !ok || !now.Before(entry.expires) {
		return accountState{}, false
	}
	return entry.state, true
}

// generation is the snapshot a reader takes before reading the database.
func (cache *accountStateCache) generation() uint64 {
	if cache == nil {
		return 0
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	return cache.evictions
}

func (cache *accountStateCache) put(userID bson.ObjectID, state accountState, now time.Time, generation uint64) {
	if cache == nil {
		return
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.evictions != generation {
		return
	}
	if len(cache.entries) >= accountStateMaxEntries {
		for id, entry := range cache.entries {
			if !now.Before(entry.expires) {
				delete(cache.entries, id)
			}
		}
		// Still full of live entries: start over rather than grow without bound.
		if len(cache.entries) >= accountStateMaxEntries {
			cache.entries = map[bson.ObjectID]cachedAccountState{}
		}
	}
	cache.entries[userID] = cachedAccountState{state: state, expires: now.Add(accountStateTTL)}
}

// evict forgets a user so this replica sees a reset or deletion immediately.
func (cache *accountStateCache) evict(userID bson.ObjectID) {
	if cache == nil {
		return
	}
	cache.mu.Lock()
	delete(cache.entries, userID)
	cache.evictions++
	cache.mu.Unlock()
}

// tokenSurvivesReset reports whether a token issued at iat is still valid
// given the account's last credential reset. JWT iat has one-second precision,
// so the reset time is compared at that granularity.
func tokenSurvivesReset(iat *jwt.NumericDate, credentialsChangedAt *time.Time) bool {
	if credentialsChangedAt == nil {
		return true
	}
	return iat != nil && !iat.Time.Before(credentialsChangedAt.Truncate(time.Second))
}

func (app *application) generateJWT(uid, email, role, appID string) (string, error) {
	return app.generateJWTWithTTL(uid, email, role, appID, 7*24*time.Hour)
}

func (app *application) generateAccessJWT(uid, email, role, appID string) (string, error) {
	return app.generateJWTWithTTL(uid, email, role, appID, app.accessTokenTTL())
}

func (app *application) generateJWTWithTTL(uid, email, role, appID string, lifetime time.Duration) (string, error) {
	claims := Claims{
		UID:   uid,
		Email: email,
		Role:  role,
		AppID: appID,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    app.config.JWTIssuer,
			Subject:   uid,
			Audience:  jwt.ClaimStrings{app.config.JWTAudience},
			ID:        bson.NewObjectID().Hex(),
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(lifetime)),
			IssuedAt:  jwt.NewNumericDate(time.Now()),
		},
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return token.SignedString([]byte(app.config.JWTSecret))
}
