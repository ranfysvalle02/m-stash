package main

// Integration tests run the real HTTP handler against a real MongoDB replica
// set (transactions are required). They are skipped unless
// MSTASH_TEST_MONGO_URI is set, so `go test ./...` stays fast and offline:
//
//	MSTASH_TEST_MONGO_URI="mongodb://localhost:27017/?replicaSet=rs0" go test -run Integration ./...
//
// or `make test-integration`, which starts a throwaway replica set in Docker.
// CI always runs them. Each test gets its own database, dropped afterwards.

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"golang.org/x/crypto/bcrypt"
)

// fakeIdP stands in for GitHub: each authorization "code" maps to an identity.
type fakeIdP struct{ identities map[string]VerifiedIdentity }

func (fakeIdP) Name() string { return "github" }
func (fakeIdP) AuthorizeURL(_, state, _ string) string {
	return "https://idp.test/authorize?state=" + url.QueryEscape(state)
}
func (f fakeIdP) Exchange(_ context.Context, _, code, _ string) (VerifiedIdentity, error) {
	return f.identities[code], nil
}

type harness struct {
	t      *testing.T
	ctx    context.Context
	app    *application
	db     *mongo.Database
	server *httptest.Server
}

func newHarness(t *testing.T, identities map[string]VerifiedIdentity) *harness {
	t.Helper()
	uri := os.Getenv("MSTASH_TEST_MONGO_URI")
	if uri == "" {
		t.Skip("set MSTASH_TEST_MONGO_URI to a MongoDB replica set to run integration tests")
	}
	ctx := context.Background()
	client, err := mongo.Connect(options.Client().ApplyURI(uri))
	if err != nil {
		t.Fatal(err)
	}
	suffix, _ := randomHex(6)
	db := client.Database("itest_" + suffix)
	t.Cleanup(func() {
		_ = db.Drop(context.Background())
		_ = client.Disconnect(context.Background())
	})
	if _, err := db.Collection("_users").Indexes().CreateOne(ctx, mongo.IndexModel{
		Keys: bson.D{{Key: "appId", Value: 1}, {Key: "email", Value: 1}}, Options: options.Index().SetUnique(true),
	}); err != nil {
		t.Fatal(err)
	}
	for _, ensure := range []func(context.Context, *mongo.Database) error{
		ensureAppIndexes, ensureNamespaceIndexes, ensureOutboxIndexes, ensureAuthRateLimitIndexes,
		ensureSessionIndexes, ensureWebhookIndexes, ensureVibeShareIndexes, ensureVibeRunIndexes, ensureOAuthIndexes,
		ensureEmailTokenIndexes, ensureReactionIndexes,
	} {
		if err := ensure(ctx, db); err != nil {
			t.Fatal(err)
		}
	}
	cfg := Config{
		JWTSecret: "integration-secret-integration-secret-0123456789", JWTIssuer: "m-stash", JWTAudience: "m-stash-api",
		AccessTokenTTL: 15 * time.Minute, RefreshSessionTTL: 24 * time.Hour, AllowedOrigins: []string{"*"},
		BuilderSignupOpen: true, BuilderSignupDailyLimit: 1000, FreeTierMaxApps: 3,
		TrySandbox: true, TrySandboxTTL: 24 * time.Hour, VibeShareTTL: 72 * time.Hour, VibeMaxSandboxes: 100, VibeDailyLimit: 1000,
		VibeLearn: true, PublicStats: true,
	}
	app := newApplication(cfg, db, client)
	app.oauthAdapters = map[string]OAuthAdapter{"github": fakeIdP{identities: identities}}
	limiter := newAuthRateLimiter(db, 10_000, time.Minute)
	app.vibeLimiter, app.vibeDailyLimiter, app.builderSignupLimiter = limiter, limiter, limiter
	app.builderSignupDailyLimiter, app.tryLimiter, app.oauthLimiter, app.emailLimiter = limiter, limiter, limiter, limiter
	t.Cleanup(app.emailJobs.Wait)
	server := httptest.NewServer(app.Handler(limiter))
	t.Cleanup(server.Close)
	return &harness{t: t, ctx: ctx, app: app, db: db, server: server}
}

// browser is a cookie-carrying client that never follows redirects, so tests
// can inspect every hop of a flow.
type browser struct {
	h      *harness
	client *http.Client
	bearer string
	appKey string
	// origin, when set, is sent as the Origin header like a browser page would.
	origin string
}

func (h *harness) browser() *browser {
	jar, _ := cookiejar.New(nil)
	return &browser{h: h, client: &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

type response struct {
	status int
	body   []byte
	header http.Header
}

func (r response) json() map[string]any {
	var out map[string]any
	_ = json.Unmarshal(r.body, &out)
	return out
}

func (r response) data() map[string]any {
	data, _ := r.json()["data"].(map[string]any)
	return data
}

func (b *browser) do(method, path string, body any) response {
	b.h.t.Helper()
	var reader io.Reader
	if body != nil {
		encoded, _ := json.Marshal(body)
		reader = bytes.NewReader(encoded)
	}
	request, _ := http.NewRequest(method, b.h.server.URL+path, reader)
	request.Header.Set("Content-Type", "application/json")
	if b.bearer != "" {
		request.Header.Set("Authorization", "Bearer "+b.bearer)
	}
	if b.appKey != "" {
		request.Header.Set(appKeyHeader, b.appKey)
	}
	if b.origin != "" {
		request.Header.Set("Origin", b.origin)
	}
	if token := b.cookie("m_stash_csrf"); token != "" {
		request.Header.Set("X-CSRF-Token", token)
	}
	resp, err := b.client.Do(request)
	if err != nil {
		b.h.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return response{status: resp.StatusCode, body: raw, header: resp.Header}
}

func (b *browser) cookie(name string) string {
	base, _ := url.Parse(b.h.server.URL)
	for _, cookie := range b.client.Jar.Cookies(base) {
		if cookie.Name == name {
			return cookie.Value
		}
	}
	return ""
}

func expectStatus(t *testing.T, label string, got response, want int) {
	t.Helper()
	if got.status != want {
		t.Fatalf("%s: status %d, want %d: %s", label, got.status, want, got.body)
	}
}

// socialLogin drives console start -> provider -> callback and returns where
// the browser lands.
func (b *browser) socialLogin(code, next string) *url.URL {
	b.h.t.Helper()
	start := b.do("GET", "/v1/auth/oauth/github/start?console=1&next="+url.QueryEscape(next), nil)
	expectStatus(b.h.t, "oauth start", start, http.StatusFound)
	authorize, _ := url.Parse(start.header.Get("Location"))
	callback := b.do("GET", "/v1/auth/oauth/github/callback?code="+url.QueryEscape(code)+"&state="+url.QueryEscape(authorize.Query().Get("state")), nil)
	expectStatus(b.h.t, "oauth callback", callback, http.StatusFound)
	landed, _ := url.Parse(callback.header.Get("Location"))
	return landed
}

// socialSignIn completes a console social login and returns the exchange body.
func (b *browser) socialSignIn(code string) map[string]any {
	b.h.t.Helper()
	landed := b.socialLogin(code, "/console")
	if landed.Query().Get("oauth_code") == "" {
		b.h.t.Fatalf("no oauth_code: %s", landed)
	}
	exchange := b.do("POST", "/v1/builder/auth/oauth/exchange", map[string]any{"code": landed.Query().Get("oauth_code")})
	expectStatus(b.h.t, "builder exchange", exchange, http.StatusOK)
	return exchange.json()
}

func (b *browser) passwordBuilder(email string) string {
	b.h.t.Helper()
	signup := b.do("POST", "/v1/builder/auth/signup", map[string]any{"email": email, "password": "builder-password-123"})
	expectStatus(b.h.t, "builder signup", signup, http.StatusCreated)
	return signup.json()["token"].(string)
}

func (h *harness) operator() *browser {
	h.t.Helper()
	hash, _ := bcrypt.GenerateFromPassword([]byte("operator-password-123"), bcrypt.MinCost)
	if _, err := h.db.Collection("_users").InsertOne(h.ctx, User{ID: bson.NewObjectID(), AppID: bson.NilObjectID, Email: "op@example.com", PasswordHash: string(hash), Role: operatorRole, CreatedAt: time.Now().UTC()}); err != nil {
		h.t.Fatal(err)
	}
	op := h.browser()
	expectStatus(h.t, "operator login", op.do("POST", "/v1/builder/auth/login", map[string]any{"email": "op@example.com", "password": "operator-password-123"}), http.StatusOK)
	return op
}

func (h *harness) vibeSandbox() *vibeSandbox {
	h.t.Helper()
	sandbox, err := h.app.provisionVibeSandbox(h.ctx, appVibe{Spec: finalizeRecipe(vibeRecipes[0].build()), Idea: "an arcade", Source: vibeSourceRecipe, CreatedAt: time.Now()})
	if err != nil {
		h.t.Fatal(err)
	}
	return sandbox
}

// appLogin signs in to an app (not the console) and returns the bearer token.
func (h *harness) appLogin(publishableKey, email, password string) response {
	client := h.browser()
	client.appKey = publishableKey
	return client.do("POST", "/v1/auth/login", map[string]any{"email": email, "password": password})
}

// ---------------------------------------------------------------------------

func TestIntegrationBuilderSocialLogin(t *testing.T) {
	h := newHarness(t, map[string]VerifiedIdentity{
		"ada":      {Subject: "gh-ada", Email: "Ada@Example.com", EmailVerified: true},
		"pwclash":  {Subject: "gh-pw", Email: "pw@example.com", EmailVerified: true},
		"unverify": {Subject: "gh-unv", Email: "x@example.com", EmailVerified: false},
		"late":     {Subject: "gh-late", Email: "late@example.com", EmailVerified: true},
	})
	sandbox := h.vibeSandbox()
	pk := sandbox.record.PublishableKey

	t.Run("new builder lands back on the keep link with a one-time code", func(t *testing.T) {
		visitor := h.browser()
		landed := visitor.socialLogin("ada", "/console?claim="+pk+"&name=Neon+Arcade")
		if landed.Path != "/console" || landed.Query().Get("claim") != pk || landed.Query().Get("name") != "Neon Arcade" {
			t.Fatalf("landed on %s", landed)
		}
		code := landed.Query().Get("oauth_code")
		exchange := visitor.do("POST", "/v1/builder/auth/oauth/exchange", map[string]any{"code": code})
		expectStatus(t, "exchange", exchange, http.StatusOK)
		builder := exchange.json()["builder"].(map[string]any)
		if exchange.json()["isNewUser"] != true || builder["email"] != "ada@example.com" || builder["plan"] != freePlan {
			t.Fatalf("exchange = %s", exchange.body)
		}
		expectStatus(t, "replayed code", visitor.do("POST", "/v1/builder/auth/oauth/exchange", map[string]any{"code": code}), http.StatusUnauthorized)
		me := visitor.do("GET", "/v1/builder/me", nil)
		if me.status != http.StatusOK || me.data()["email"] != "ada@example.com" {
			t.Fatalf("session not established: %s", me.body)
		}
		claim := visitor.do("POST", "/v1/builder/apps/claim", map[string]any{"publishableKey": pk, "claimToken": sandbox.claimToken})
		expectStatus(t, "claim after social signup", claim, http.StatusOK)
	})

	t.Run("returning login is not a new user", func(t *testing.T) {
		if h.browser().socialSignIn("ada")["isNewUser"] != false {
			t.Fatal("second login reported a new user")
		}
	})

	t.Run("console and app tickets are not interchangeable", func(t *testing.T) {
		client := h.browser()
		code := client.socialLogin("ada", "/console").Query().Get("oauth_code")
		client.appKey = pk
		expectStatus(t, "console code at app exchange", client.do("POST", "/v1/auth/oauth/exchange", map[string]any{"code": code}), http.StatusUnauthorized)
	})

	t.Run("redirect can never leave the console", func(t *testing.T) {
		for _, next := range []string{"https://evil.example/steal", "//evil.example/console", "/admin", "/console/../admin"} {
			landed := h.browser().socialLogin("ada", next)
			if landed.Host != strings.TrimPrefix(h.server.URL, "http://") || landed.Path != "/console" {
				t.Fatalf("next=%q escaped to %s", next, landed)
			}
		}
	})

	t.Run("a password builder is never adopted by a provider email", func(t *testing.T) {
		h.browser().passwordBuilder("pw@example.com")
		if got := h.browser().socialLogin("pwclash", "/console").Query().Get("oauth_error"); got != "account_exists_link_required" {
			t.Fatalf("oauth_error = %q", got)
		}
	})

	t.Run("unverified provider email is refused", func(t *testing.T) {
		if got := h.browser().socialLogin("unverify", "/console").Query().Get("oauth_error"); got != "email_unverified" {
			t.Fatalf("oauth_error = %q", got)
		}
	})

	t.Run("closed signup refuses new builders but not existing ones", func(t *testing.T) {
		if _, err := h.db.Collection(runtimeSettingsCollection).UpdateOne(h.ctx, bson.M{"_id": runtimeSettingsDocID},
			bson.M{"$set": bson.M{"builderSignupOpen": false}}, options.UpdateOne().SetUpsert(true)); err != nil {
			t.Fatal(err)
		}
		h.app.settings.refresh(h.ctx)
		t.Cleanup(func() {
			_, _ = h.db.Collection(runtimeSettingsCollection).DeleteOne(h.ctx, bson.M{"_id": runtimeSettingsDocID})
			h.app.settings.refresh(h.ctx)
		})
		if got := h.browser().socialLogin("late", "/console").Query().Get("oauth_error"); got != "signup_closed" {
			t.Fatalf("oauth_error = %q", got)
		}
		h.browser().socialSignIn("ada")
	})
}

func TestIntegrationDeletedSocialBuilderCanReturn(t *testing.T) {
	h := newHarness(t, map[string]VerifiedIdentity{"ada": {Subject: "gh-ada", Email: "ada@example.com", EmailVerified: true}})
	first := h.browser().socialSignIn("ada")["builder"].(map[string]any)["id"].(string)

	op := h.operator()
	expectStatus(t, "operator deletes builder", op.do("DELETE", "/v1/admin/builders/"+first, nil), http.StatusNoContent)
	if left, _ := h.db.Collection(identityCollectionName).CountDocuments(h.ctx, bson.M{"appId": bson.NilObjectID}); left != 0 {
		t.Fatalf("deleting a builder must unlink their social identities, %d left", left)
	}

	again := h.browser().socialSignIn("ada")
	if again["isNewUser"] != true || again["builder"].(map[string]any)["id"] == first {
		t.Fatalf("a deleted builder must be able to sign up again: %v", again)
	}

	// An identity orphaned before the cleanup existed must not lock anyone out.
	ghost := bson.NewObjectID()
	if err := h.app.linkIdentity(h.ctx, bson.NilObjectID, ghost, VerifiedIdentity{Provider: "github", Subject: "gh-ghost", Email: "ghost@example.com", EmailVerified: true}); err != nil {
		t.Fatal(err)
	}
	h.app.oauthAdapters["github"] = fakeIdP{identities: map[string]VerifiedIdentity{"ghost": {Subject: "gh-ghost", Email: "ghost@example.com", EmailVerified: true}}}
	if h.browser().socialSignIn("ghost")["isNewUser"] != true {
		t.Fatal("an orphaned identity should be dropped and the sign-in treated as new")
	}
}

func TestIntegrationOwnerLogin(t *testing.T) {
	h := newHarness(t, nil)
	sandbox := h.vibeSandbox()
	pk := sandbox.record.PublishableKey
	builder := h.browser()
	builder.passwordBuilder("keeper@example.com")
	claim := builder.do("POST", "/v1/builder/apps/claim", map[string]any{"publishableKey": pk, "claimToken": sandbox.claimToken})
	expectStatus(t, "claim", claim, http.StatusOK)
	appID := claim.data()["id"].(string)
	ownerPath := "/v1/builder/apps/" + appID + "/owner"

	owners := builder.do("GET", ownerPath, nil).data()["emails"].([]any)
	if len(owners) != 1 || owners[0] != sandbox.owner.Email {
		t.Fatalf("owners = %v", owners)
	}

	oldOwner := h.appLogin(pk, sandbox.owner.Email, sandbox.owner.Password)
	expectStatus(t, "generated owner before reset", oldOwner, http.StatusOK)
	oldToken := oldOwner.json()["token"].(string)
	// JWT iat has one-second precision; make the reset strictly later.
	time.Sleep(1100 * time.Millisecond)

	expectStatus(t, "set owner", builder.do("PUT", ownerPath, map[string]any{"email": "Me@Example.com", "password": "my-owner-password-1"}), http.StatusOK)

	t.Run("the generated owner is replaced, including tokens already issued", func(t *testing.T) {
		expectStatus(t, "old owner login", h.appLogin(pk, sandbox.owner.Email, sandbox.owner.Password), http.StatusUnauthorized)
		stale := h.browser()
		stale.appKey, stale.bearer = pk, oldToken
		expectStatus(t, "old owner token writes shared data", stale.do("POST", "/v1/shared/resources/scores",
			map[string]any{"slug": "stale", "title": "Stale", "visibility": "public", "data": map[string]any{}}), http.StatusForbidden)
	})

	t.Run("the new owner signs in and writes shared data", func(t *testing.T) {
		login := h.appLogin(pk, "me@example.com", "my-owner-password-1")
		expectStatus(t, "new owner login", login, http.StatusOK)
		owner := h.browser()
		owner.appKey, owner.bearer = pk, login.json()["token"].(string)
		expectStatus(t, "owner shared write", owner.do("POST", "/v1/shared/resources/scores",
			map[string]any{"slug": "top", "title": "Top", "visibility": "public", "data": map[string]any{"n": 1}}), http.StatusCreated)
		if got := builder.do("GET", ownerPath, nil).data()["emails"].([]any); len(got) != 1 || got[0] != "me@example.com" {
			t.Fatalf("owners = %v", got)
		}
	})

	t.Run("guards", func(t *testing.T) {
		member := h.browser()
		member.appKey = pk
		expectStatus(t, "member signup", member.do("POST", "/v1/auth/signup", map[string]any{"email": "member@example.com", "password": "member-password-123", "username": "member1"}), http.StatusCreated)
		expectStatus(t, "member email takeover", builder.do("PUT", ownerPath, map[string]any{"email": "member@example.com", "password": "my-owner-password-1"}), http.StatusConflict)
		expectStatus(t, "sandbox email", builder.do("PUT", ownerPath, map[string]any{"email": "a@sandbox.invalid", "password": "my-owner-password-1"}), http.StatusBadRequest)
		expectStatus(t, "short password", builder.do("PUT", ownerPath, map[string]any{"email": "co@example.com", "password": "short"}), http.StatusBadRequest)
		expectStatus(t, "second owner", builder.do("PUT", ownerPath, map[string]any{"email": "co@example.com", "password": "co-owner-password-1"}), http.StatusOK)
		if got := builder.do("GET", ownerPath, nil).data()["emails"].([]any); len(got) != 2 {
			t.Fatalf("a second owner should be added: %v", got)
		}
		stranger := h.browser()
		stranger.passwordBuilder("stranger@example.com")
		expectStatus(t, "stranger reads owner", stranger.do("GET", ownerPath, nil), http.StatusNotFound)
		expectStatus(t, "stranger sets owner", stranger.do("PUT", ownerPath, map[string]any{"email": "evil@example.com", "password": "evil-password-1234"}), http.StatusNotFound)
	})
}

func TestIntegrationSignupConflictCodes(t *testing.T) {
	h := newHarness(t, nil)
	member := h.browser()
	member.appKey = h.vibeSandbox().record.PublishableKey
	signup := func(email, username string) response {
		return member.do("POST", "/v1/auth/signup", map[string]any{
			"email": email, "password": "member-password-123", "username": username,
		})
	}
	expectStatus(t, "initial signup", signup("member@example.com", "member1"), http.StatusCreated)
	for _, tc := range []struct{ email, username, code string }{
		{"MEMBER@example.com", "other1", "email_taken"},
		{"other@example.com", "MEMBER1", "username_taken"},
		{"member@example.com", "member1", "email_taken"},
	} {
		got := signup(tc.email, tc.username)
		expectStatus(t, tc.code, got, http.StatusConflict)
		if got.json()["code"] != tc.code || got.json()["error"] != "Email or username is already claimed" {
			t.Fatalf("conflict response = %s", got.body)
		}
	}
}

func TestIntegrationOperatorPasswordResetRetiresBuilderTokens(t *testing.T) {
	h := newHarness(t, nil)
	builder := h.browser()
	oldToken := builder.passwordBuilder("reset@example.com")
	id := builder.do("GET", "/v1/builder/me", nil).data()["id"].(string)
	time.Sleep(1100 * time.Millisecond)

	op := h.operator()
	expectStatus(t, "operator resets password", op.do("PATCH", "/v1/admin/builders/"+id, map[string]any{"password": "brand-new-password-1"}), http.StatusOK)

	stale := h.browser()
	stale.bearer = oldToken
	expectStatus(t, "token from before the reset", stale.do("GET", "/v1/builder/me", nil), http.StatusForbidden)
	expectStatus(t, "old password", h.browser().do("POST", "/v1/builder/auth/login", map[string]any{"email": "reset@example.com", "password": "builder-password-123"}), http.StatusUnauthorized)
	fresh := h.browser()
	login := fresh.do("POST", "/v1/builder/auth/login", map[string]any{"email": "reset@example.com", "password": "brand-new-password-1"})
	expectStatus(t, "new password", login, http.StatusOK)
	fresh.bearer = login.json()["token"].(string)
	expectStatus(t, "fresh token", fresh.do("GET", "/v1/builder/me", nil), http.StatusOK)
}

func TestIntegrationVibeLedgerFollowsAnAppToItsClaim(t *testing.T) {
	h := newHarness(t, nil)
	visitor := h.browser()
	launch := visitor.do("POST", "/v1/vibe", map[string]any{"recipe": "storefront"})
	expectStatus(t, "recipe launch", launch, http.StatusOK)
	body := launch.json()
	shareID := body["share"].(map[string]any)["id"].(string)
	pk := body["publishableKey"].(string)
	claimToken := body["claim"].(map[string]any)["token"].(string)

	for _, asset := range []string{"preview", "zip", "skill.md"} {
		expectStatus(t, asset, visitor.do("GET", "/v1/vibe/"+shareID+"/"+asset, nil), http.StatusOK)
	}
	visitor.passwordBuilder("vibe@example.com")
	expectStatus(t, "claim", visitor.do("POST", "/v1/builder/apps/claim", map[string]any{"publishableKey": pk, "claimToken": claimToken}), http.StatusOK)

	var run vibeRun
	if err := h.db.Collection(vibeRunsCollection).FindOne(h.ctx, bson.M{"_id": shareID}).Decode(&run); err != nil {
		t.Fatal(err)
	}
	for _, event := range []string{vibeEventPreview, vibeEventZip, vibeEventSkill, vibeEventClaim} {
		if run.FirstAt[event].IsZero() {
			t.Errorf("run never recorded %q: %+v", event, run.FirstAt)
		}
	}
	if raw, _ := bson.Marshal(run); bytes.Contains(raw, []byte("Riff")) {
		t.Fatal("the run ledger must not store app names or idea text")
	}
	var claimed AppRecord
	if err := h.db.Collection(appsCollectionName).FindOne(h.ctx, bson.M{"publishableKey": pk}).Decode(&claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.Sandbox || claimed.Vibe == nil || len(claimed.Vibe.Spec.Sections) == 0 {
		t.Fatalf("the spec must survive the claim: %+v", claimed.Vibe)
	}

	op := h.operator()
	funnel := op.do("GET", "/v1/admin/overview", nil).data()["vibeFunnel"].(map[string]any)
	cohort := funnel["cohorts"].([]any)[0].(map[string]any)
	if cohort["runs"] != float64(1) || cohort["claimed"] != float64(1) || cohort["claimRate"] != float64(1) {
		t.Fatalf("funnel cohort = %v", cohort)
	}
}

func TestIntegrationBuildKitCarriesShapesNotValues(t *testing.T) {
	h := newHarness(t, nil)
	builder := h.browser()
	builder.passwordBuilder("kit@example.com")
	created := builder.do("POST", "/v1/builder/apps", map[string]any{"slug": "noodle-bar", "displayName": "Noodle Bar", "adminEmail": "owner@noodle.test", "adminPassword": "owner-password-123"})
	expectStatus(t, "create app", created, http.StatusCreated)
	appID := created.data()["id"].(string)
	pk := created.data()["publishableKey"].(string)

	login := h.appLogin(pk, "owner@noodle.test", "owner-password-123")
	owner := h.browser()
	owner.appKey, owner.bearer = pk, login.json()["token"].(string)
	expectStatus(t, "menu", owner.do("POST", "/v1/shared/resources/menu", map[string]any{"slug": "ramen", "title": "Ramen", "visibility": "public",
		"data": map[string]any{"dish": "SECRET-DISH", "price": 14.5, "spicy": false}}), http.StatusCreated)

	kit := builder.do("GET", "/v1/builder/apps/"+appID+"/starter.zip", nil)
	expectStatus(t, "kit", kit, http.StatusOK)
	reader, err := zip.NewReader(bytes.NewReader(kit.body), int64(len(kit.body)))
	if err != nil {
		t.Fatal(err)
	}
	var spec vibeSpec
	for _, file := range reader.File {
		handle, _ := file.Open()
		contents, _ := io.ReadAll(handle)
		handle.Close()
		if bytes.Contains(contents, []byte("SECRET-DISH")) || bytes.Contains(contents, []byte("owner-password-123")) {
			t.Fatalf("%s leaked a record value or credential", file.Name)
		}
		if file.Name == "m-stash-starter/mstash.json" {
			_ = json.Unmarshal(contents, &spec)
		}
	}
	if len(spec.Sections) != 1 || spec.Sections[0].Type != "menu" || spec.Sections[0].Audience != vibeAudienceOwner {
		t.Fatalf("inferred spec = %+v", spec)
	}
	stranger := h.browser()
	stranger.passwordBuilder("other@example.com")
	expectStatus(t, "stranger kit", stranger.do("GET", "/v1/builder/apps/"+appID+"/starter.zip", nil), http.StatusNotFound)
}

func TestIntegrationSecretKeyIsWriteOnly(t *testing.T) {
	h := newHarness(t, nil)
	builder := h.browser()
	builder.passwordBuilder("sk@example.com")
	created := builder.do("POST", "/v1/builder/apps", map[string]any{"slug": "sk-app", "displayName": "SK", "adminEmail": "owner@sk.test", "adminPassword": "owner-password-123"})
	expectStatus(t, "create app", created, http.StatusCreated)
	service := h.browser()
	service.appKey, service.bearer = created.data()["publishableKey"].(string), created.json()["secretKey"].(string)

	expectStatus(t, "secret key creates", service.do("POST", "/v1/shared/resources/menus", map[string]any{"slug": "hidden", "title": "Hidden", "visibility": "private",
		"content": "TOP-SECRET", "data": map[string]any{"likes": 0}}), http.StatusCreated)
	increment := service.do("PATCH", "/v1/shared/resources/menus/hidden", map[string]any{"op": "increment", "field": "data.likes", "by": 0})
	if increment.status != http.StatusNoContent || len(increment.body) != 0 {
		t.Fatalf("secret-key increment must be 204 with no body, got %d %s", increment.status, increment.body)
	}
	expectStatus(t, "secret key read", service.do("GET", "/v1/shared/resources/menus/hidden", nil), http.StatusForbidden)
}

func TestIntegrationPublicStatsCountOnlyLiveApps(t *testing.T) {
	h := newHarness(t, nil)
	h.vibeSandbox() // sandbox users are not stashers
	builder := h.browser()
	builder.passwordBuilder("stats@example.com")
	created := builder.do("POST", "/v1/builder/apps", map[string]any{"slug": "stats-app", "displayName": "Stats", "adminEmail": "owner@stats.test", "adminPassword": "owner-password-123"})
	expectStatus(t, "create app", created, http.StatusCreated)

	stats := h.browser().do("GET", "/v1/stats", nil)
	expectStatus(t, "stats", stats, http.StatusOK)
	data := stats.data()
	if data["builders"] != float64(1) || data["appUsers"] != float64(1) || data["stashers"] != float64(2) || data["liveApps"] != float64(1) {
		t.Fatalf("stats = %v", data)
	}
	for _, forbidden := range []string{"stats@example.com", "owner@stats.test", "Stats"} {
		if bytes.Contains(stats.body, []byte(forbidden)) {
			t.Fatalf("stats leaked %q", forbidden)
		}
	}
}

// --- Email verification and password reset --------------------------------

// emailFixture is a harness with a recording mailer and a live app (sandboxes
// never mail) whose browser origins are restricted to https://myapp.example.
type emailFixture struct {
	*harness
	mailer   *recordingEmailSender
	appID    string
	pk       string
	otherPK  string
	ownerApp *browser
}

func newEmailFixture(t *testing.T) *emailFixture {
	t.Helper()
	h := newHarness(t, nil)
	mailer := &recordingEmailSender{}
	h.app.emailSender = mailer
	// Email requires a canonical origin; links never use the request's Host.
	h.app.config.PublicBaseURL = h.server.URL
	builder := h.browser()
	builder.passwordBuilder("email-owner@example.com")
	h.app.emailJobs.Wait()
	created := builder.do("POST", "/v1/builder/apps", map[string]any{
		"slug": "email-app", "displayName": "Email App", "allowedOrigins": []string{"https://myapp.example"},
		"adminEmail": "admin@emailapp.test", "adminPassword": "admin-password-123",
	})
	expectStatus(t, "create app", created, http.StatusCreated)
	other := builder.do("POST", "/v1/builder/apps", map[string]any{"slug": "other-email-app", "displayName": "Other"})
	expectStatus(t, "create other app", other, http.StatusCreated)
	return &emailFixture{
		harness: h, mailer: mailer, ownerApp: builder, appID: created.data()["id"].(string),
		pk: created.data()["publishableKey"].(string), otherPK: other.data()["publishableKey"].(string),
	}
}

func (f *emailFixture) member(email string) *browser {
	f.t.Helper()
	b := f.browser()
	b.appKey = f.pk
	signup := b.do("POST", "/v1/auth/signup", map[string]any{"email": email, "password": "member-password-123", "username": strings.Split(email, "@")[0]})
	expectStatus(f.t, "member signup", signup, http.StatusCreated)
	b.bearer = signup.json()["token"].(string)
	return b
}

// mailTo waits for background delivery and returns the newest message, which
// must be addressed to address, plus the link it carries.
func (f *emailFixture) mailTo(address string) (emailMessage, *url.URL) {
	f.t.Helper()
	f.app.emailJobs.Wait()
	msg, ok := f.mailer.last()
	if !ok || msg.To != address {
		f.t.Fatalf("expected mail to %s, got %+v", address, msg)
	}
	for _, line := range strings.Split(msg.Text, "\n") {
		if strings.HasPrefix(line, "http") {
			link, err := url.Parse(strings.TrimSpace(line))
			if err != nil {
				f.t.Fatal(err)
			}
			return msg, link
		}
	}
	f.t.Fatalf("no link in mail:\n%s", msg.Text)
	return msg, nil
}

func TestIntegrationEmailVerification(t *testing.T) {
	f := newEmailFixture(t)
	member := f.member("ada@example.com")
	if user := member.do("GET", "/v1/auth/verify", nil).json()["claims"].(map[string]any); user["emailVerified"] != false {
		t.Fatalf("a new password account starts unverified: %v", user)
	}
	// Verification is a signal, never a gate: unverified accounts sign in.
	expectStatus(t, "unverified login", f.appLogin(f.pk, "ada@example.com", "member-password-123"), http.StatusOK)

	_, link := f.mailTo("ada@example.com")
	if link.Path != "/verify-email" || link.Query().Get("app") != f.pk || !strings.HasPrefix(link.Query().Get("token"), "ev_") {
		t.Fatalf("signup link = %s", link)
	}
	token := link.Query().Get("token")

	t.Run("tokens are bound to their app", func(t *testing.T) {
		other := f.browser()
		other.appKey = f.otherPK
		expectStatus(t, "foreign app", other.do("POST", "/v1/auth/verify-email/confirm", map[string]any{"token": token}), http.StatusUnauthorized)
	})

	t.Run("the hosted page may confirm despite the app's origin allow-list", func(t *testing.T) {
		evil := f.browser()
		evil.appKey, evil.origin = f.pk, "https://evil.example"
		expectStatus(t, "foreign origin", evil.do("POST", "/v1/auth/verify-email/confirm", map[string]any{"token": token}), http.StatusForbidden)

		hosted := f.browser()
		hosted.appKey, hosted.origin = f.pk, f.server.URL
		// The first-party allowance is scoped to the email routes only.
		expectStatus(t, "hosted origin elsewhere", hosted.do("POST", "/v1/auth/login", map[string]any{"email": "ada@example.com", "password": "member-password-123"}), http.StatusForbidden)
		confirm := hosted.do("POST", "/v1/auth/verify-email/confirm", map[string]any{"token": token})
		expectStatus(t, "hosted confirm", confirm, http.StatusOK)
		if confirm.json()["user"].(map[string]any)["emailVerified"] != true {
			t.Fatalf("confirm = %s", confirm.body)
		}
		expectStatus(t, "replay", hosted.do("POST", "/v1/auth/verify-email/confirm", map[string]any{"token": token}), http.StatusUnauthorized)
	})

	if claims := member.do("GET", "/v1/auth/verify", nil).json()["claims"].(map[string]any); claims["emailVerified"] != true {
		t.Fatalf("claims should report the verified email: %v", claims)
	}
	resend := member.do("POST", "/v1/auth/verify-email/request", map[string]any{})
	expectStatus(t, "resend when verified", resend, http.StatusOK)
	if resend.json()["alreadyVerified"] != true {
		t.Fatalf("resend = %s", resend.body)
	}

	t.Run("anonymous resends without credentials need an email", func(t *testing.T) {
		anon := f.browser()
		anon.appKey = f.pk
		expectStatus(t, "no email, no session", anon.do("POST", "/v1/auth/verify-email/request", map[string]any{}), http.StatusUnauthorized)
	})

	t.Run("sandboxes are never mailed", func(t *testing.T) {
		before := f.mailer.count()
		sandboxMember := f.browser()
		sandboxMember.appKey = f.vibeSandbox().record.PublishableKey
		expectStatus(t, "sandbox signup", sandboxMember.do("POST", "/v1/auth/signup", map[string]any{"email": "sandboxer@example.com", "password": "member-password-123", "username": "sandboxer"}), http.StatusCreated)
		// Anonymous tenants must not be able to relay mail to arbitrary inboxes.
		expectStatus(t, "sandbox reset", sandboxMember.do("POST", "/v1/auth/password-reset/request", map[string]any{"email": "sandboxer@example.com"}), http.StatusServiceUnavailable)
		expectStatus(t, "sandbox verify", sandboxMember.do("POST", "/v1/auth/verify-email/request", map[string]any{"email": "sandboxer@example.com"}), http.StatusServiceUnavailable)
		f.app.emailJobs.Wait()
		if f.mailer.count() != before {
			t.Fatal("a sandbox signup sent mail")
		}
	})
}

func TestIntegrationPasswordReset(t *testing.T) {
	f := newEmailFixture(t)
	member := f.member("grace@example.com")
	f.app.emailJobs.Wait()
	anon := f.browser()
	anon.appKey = f.pk
	request := func(email string, extra map[string]any) response {
		body := map[string]any{"email": email}
		for key, value := range extra {
			body[key] = value
		}
		return anon.do("POST", "/v1/auth/password-reset/request", body)
	}

	t.Run("answers never reveal whether an account exists", func(t *testing.T) {
		known, unknown := request("grace@example.com", nil), request("nobody@example.com", nil)
		expectStatus(t, "known", known, http.StatusOK)
		expectStatus(t, "unknown", unknown, http.StatusOK)
		f.mailer.setFailing(true)
		outage := request("grace@example.com", nil)
		f.app.emailJobs.Wait()
		f.mailer.setFailing(false)
		if !bytes.Equal(known.body, unknown.body) || !bytes.Equal(known.body, outage.body) {
			t.Fatalf("responses differ: %s | %s | %s", known.body, unknown.body, outage.body)
		}
	})

	t.Run("a spoofed Host header never reaches the emailed link", func(t *testing.T) {
		f.member("hopper@example.com")
		f.app.emailJobs.Wait()
		req, _ := http.NewRequest(http.MethodPost, f.server.URL+"/v1/auth/password-reset/request", strings.NewReader(`{"email":"hopper@example.com"}`))
		req.Host = "evil.example"
		req.Header.Set(appKeyHeader, f.pk)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if _, link := f.mailTo("hopper@example.com"); "http://"+link.Host != f.server.URL {
			t.Fatalf("link host = %s, want %s", link.Host, f.server.URL)
		}
	})

	t.Run("redirects are limited to the app's origins", func(t *testing.T) {
		expectStatus(t, "foreign redirect", request("grace@example.com", map[string]any{"redirectUrl": "https://evil.example/reset"}), http.StatusBadRequest)
		expectStatus(t, "own redirect", request("grace@example.com", map[string]any{"redirectUrl": "https://myapp.example/reset"}), http.StatusOK)
		if _, link := f.mailTo("grace@example.com"); link.Host != "myapp.example" || link.Path != "/reset" {
			t.Fatalf("link = %s", link)
		}
	})

	expectStatus(t, "request", request("Grace@Example.com", nil), http.StatusOK)
	_, link := f.mailTo("grace@example.com")
	token := link.Query().Get("token")
	if link.Path != "/reset-password" || !strings.HasPrefix(token, "pr_") {
		t.Fatalf("reset link = %s", link)
	}

	expectStatus(t, "member token works before the reset", member.do("GET", "/v1/auth/verify", nil), http.StatusOK)
	time.Sleep(1100 * time.Millisecond) // JWT iat has one-second precision.
	expectStatus(t, "short password keeps the link", anon.do("POST", "/v1/auth/password-reset/confirm", map[string]any{"token": token, "password": "short"}), http.StatusBadRequest)
	expectStatus(t, "verification endpoint refuses a reset token", anon.do("POST", "/v1/auth/verify-email/confirm", map[string]any{"token": token}), http.StatusUnauthorized)
	expectStatus(t, "confirm", anon.do("POST", "/v1/auth/password-reset/confirm", map[string]any{"token": token, "password": "brand-new-password-1"}), http.StatusOK)
	expectStatus(t, "replay", anon.do("POST", "/v1/auth/password-reset/confirm", map[string]any{"token": token, "password": "another-password-12"}), http.StatusUnauthorized)

	expectStatus(t, "sessions are revoked", member.do("POST", "/v1/auth/refresh", nil), http.StatusUnauthorized)
	expectStatus(t, "member bearer token from before the reset", member.do("GET", "/v1/auth/verify", nil), http.StatusForbidden)
	expectStatus(t, "member bearer token on data routes", member.do("GET", "/v1/me/namespace", nil), http.StatusForbidden)
	expectStatus(t, "old password", f.appLogin(f.pk, "grace@example.com", "member-password-123"), http.StatusUnauthorized)
	login := f.appLogin(f.pk, "grace@example.com", "brand-new-password-1")
	expectStatus(t, "new password", login, http.StatusOK)
	if login.json()["user"].(map[string]any)["emailVerified"] != true {
		t.Fatalf("a completed reset proves the inbox: %s", login.body)
	}
	fresh := f.browser()
	fresh.appKey, fresh.bearer = f.pk, login.json()["token"].(string)
	expectStatus(t, "token issued after the reset", fresh.do("GET", "/v1/me/namespace", nil), http.StatusOK)
}

// Deleting a member from the console retires their bearer tokens at once.
func TestIntegrationDeletedMemberTokensAreRevoked(t *testing.T) {
	f := newEmailFixture(t)
	member := f.member("leaving@example.com")
	verify := member.do("GET", "/v1/auth/verify", nil)
	expectStatus(t, "before deletion", verify, http.StatusOK)
	uid := verify.json()["claims"].(map[string]any)["uid"].(string)

	expectStatus(t, "owner deletes member", f.ownerApp.do("DELETE", "/v1/builder/apps/"+f.appID+"/users/"+uid, nil), http.StatusNoContent)
	expectStatus(t, "deleted member's token", member.do("GET", "/v1/auth/verify", nil), http.StatusForbidden)
	expectStatus(t, "deleted member's data route", member.do("POST", "/v1/me/resources/notes", map[string]any{"slug": "ghost", "title": "Ghost", "visibility": "private"}), http.StatusForbidden)
}

func TestIntegrationBuilderEmailFlows(t *testing.T) {
	f := newEmailFixture(t)

	// Delivery is best-effort at signup: an outage never fails the signup.
	f.mailer.setFailing(true)
	builder := f.browser()
	oldToken := builder.passwordBuilder("lin@example.com")
	f.app.emailJobs.Wait()
	expectStatus(t, "resend during outage", builder.do("POST", "/v1/builder/auth/verify-email/request", map[string]any{}), http.StatusBadGateway)
	f.mailer.setFailing(false)

	member := f.member("member@example.com")
	expectStatus(t, "app token at builder route", member.do("POST", "/v1/builder/auth/verify-email/request", map[string]any{}), http.StatusForbidden)

	expectStatus(t, "resend", builder.do("POST", "/v1/builder/auth/verify-email/request", map[string]any{}), http.StatusOK)
	_, link := f.mailTo("lin@example.com")
	if link.Path != "/verify-email" || link.Query().Get("console") != "1" {
		t.Fatalf("console link = %s", link)
	}
	expectStatus(t, "confirm", f.browser().do("POST", "/v1/builder/auth/verify-email/confirm", map[string]any{"token": link.Query().Get("token")}), http.StatusOK)
	if me := builder.do("GET", "/v1/builder/me", nil).data(); me["emailVerified"] != true {
		t.Fatalf("me = %v", me)
	}

	time.Sleep(1100 * time.Millisecond) // JWT iat has one-second precision.
	expectStatus(t, "reset request", f.browser().do("POST", "/v1/builder/auth/password-reset/request", map[string]any{"email": "lin@example.com"}), http.StatusOK)
	_, link = f.mailTo("lin@example.com")
	token := link.Query().Get("token")
	appScoped := f.browser()
	appScoped.appKey = f.pk
	expectStatus(t, "console token at an app", appScoped.do("POST", "/v1/auth/password-reset/confirm", map[string]any{"token": token, "password": "new-builder-password-1"}), http.StatusUnauthorized)
	expectStatus(t, "reset confirm", f.browser().do("POST", "/v1/builder/auth/password-reset/confirm", map[string]any{"token": token, "password": "new-builder-password-1"}), http.StatusOK)

	stale := f.browser()
	stale.bearer = oldToken
	expectStatus(t, "bearer from before the reset", stale.do("GET", "/v1/builder/me", nil), http.StatusForbidden)
	expectStatus(t, "refresh after reset", builder.do("POST", "/v1/builder/auth/refresh", nil), http.StatusUnauthorized)
	expectStatus(t, "new password", f.browser().do("POST", "/v1/builder/auth/login", map[string]any{"email": "lin@example.com", "password": "new-builder-password-1"}), http.StatusOK)
}

// Verification proves an inbox, not who chose the password: an attacker can
// pre-register victim@ and the victim may still open the verification link.
// OAuth must keep refusing to adopt any password account.
func TestIntegrationOAuthNeverAdoptsAVerifiedPasswordAccount(t *testing.T) {
	h := newHarness(t, map[string]VerifiedIdentity{"victim": {Subject: "gh-victim", Email: "victim@example.com", EmailVerified: true}})
	h.browser().passwordBuilder("victim@example.com")
	if _, err := h.db.Collection("_users").UpdateOne(h.ctx, bson.M{"email": "victim@example.com"}, bson.M{"$set": bson.M{"emailVerified": true}}); err != nil {
		t.Fatal(err)
	}
	if got := h.browser().socialLogin("victim", "/console").Query().Get("oauth_error"); got != "account_exists_link_required" {
		t.Fatalf("oauth_error = %q, want account_exists_link_required", got)
	}
}
