package main

import (
	"context"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"go.mongodb.org/mongo-driver/v2/bson"
)

// The post-login redirect is built from this, so it must never leave /console.
func TestConsoleReturnPathStaysOnTheConsole(t *testing.T) {
	cases := map[string]string{
		"":                                     "/console",
		"/console":                             "/console",
		"/console?claim=pk_abc&name=Riff+Shop": "/console?claim=pk_abc&name=Riff+Shop",
		"https://evil.example/console":         "/console",
		"//evil.example/console":               "/console",
		"/admin":                               "/console",
		"/console/../admin":                    "/console",
		"javascript:alert(1)":                  "/console",
	}
	for input, want := range cases {
		if got := consoleReturnPath(input); got != want {
			t.Errorf("consoleReturnPath(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestBuilderSignupErrorsMapToConsoleCodes(t *testing.T) {
	if oauthErrorCode(errBuilderSignupClosed) != "signup_closed" || oauthErrorCode(errBuilderSignupFull) != "signup_capacity" {
		t.Fatal("builder signup errors need their own oauth_error codes")
	}
}

// A reset (owner replaced, password changed) must retire tokens issued before
// it while leaving tokens from the new login working.
func TestTokensIssuedBeforeACredentialResetAreRetired(t *testing.T) {
	reset := time.Date(2026, 11, 24, 5, 0, 0, 500_000_000, time.UTC)
	if !tokenSurvivesReset(jwt.NewNumericDate(reset.Add(-time.Hour)), nil) {
		t.Fatal("an account that was never reset keeps its tokens")
	}
	if tokenSurvivesReset(jwt.NewNumericDate(reset.Add(-time.Second)), &reset) {
		t.Fatal("a token from before the reset must be refused")
	}
	if !tokenSurvivesReset(jwt.NewNumericDate(reset), &reset) || !tokenSurvivesReset(jwt.NewNumericDate(reset.Add(time.Minute)), &reset) {
		t.Fatal("a token issued at or after the reset must work")
	}
	if tokenSurvivesReset(nil, &reset) {
		t.Fatal("a token without iat cannot prove it is newer than the reset")
	}
}

func TestTokenCurrentWithoutADatabase(t *testing.T) {
	app := &application{}
	if ok, err := app.tokenCurrent(context.Background(), &Claims{Role: "user", UID: "x"}); !ok || err != nil {
		t.Fatal("unit-test apps without a database accept well-formed tokens")
	}
}

func TestAccountStateCache(t *testing.T) {
	cache := newAccountStateCache()
	id := bson.NewObjectID()
	now := time.Now()
	reset := now.Add(-time.Minute)
	cache.put(id, accountState{exists: true, credentialsChangedAt: &reset}, now, cache.generation())

	state, ok := cache.get(id, now.Add(accountStateTTL-time.Second))
	if !ok || !state.exists {
		t.Fatal("a fresh entry is served from the cache")
	}
	if state.current(jwt.NewNumericDate(reset.Add(-time.Hour))) {
		t.Fatal("a token from before the reset is refused from cache")
	}
	if !state.current(jwt.NewNumericDate(now)) {
		t.Fatal("a token from after the reset is honored from cache")
	}
	if _, ok := cache.get(id, now.Add(accountStateTTL)); ok {
		t.Fatal("entries expire after accountStateTTL")
	}
	cache.evict(id)
	if _, ok := cache.get(id, now); ok {
		t.Fatal("evict removes the entry immediately")
	}
	if (accountState{}).current(jwt.NewNumericDate(now)) {
		t.Fatal("a deleted account's tokens are refused")
	}
	// A read that started before an eviction must not restore stale state.
	stale := cache.generation()
	cache.evict(id)
	cache.put(id, accountState{exists: true}, now, stale)
	if _, ok := cache.get(id, now); ok {
		t.Fatal("a put that raced an eviction is discarded")
	}
	var none *accountStateCache
	none.put(id, accountState{exists: true}, now, none.generation())
	if _, ok := none.get(id, now); ok {
		t.Fatal("a nil cache caches nothing")
	}
}
