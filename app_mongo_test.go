package main

import (
	"strings"
	"testing"
)

func TestTenantURIEncryptionRoundTrip(t *testing.T) {
	app := &application{config: Config{JWTSecret: "a-sufficiently-long-test-jwt-secret"}}
	uri := "mongodb+srv://user:p%40ss@cluster0.abcde.mongodb.net/mydb?retryWrites=true"

	sealed, err := app.encryptTenantURI(uri)
	if err != nil {
		t.Fatalf("encrypt failed: %v", err)
	}
	if sealed == uri {
		t.Fatal("ciphertext equals plaintext")
	}
	if strings.Contains(sealed, "cluster0") || strings.Contains(sealed, "p%40ss") {
		t.Fatalf("ciphertext leaks plaintext: %q", sealed)
	}

	out, err := app.decryptTenantURI(sealed)
	if err != nil {
		t.Fatalf("decrypt failed: %v", err)
	}
	if out != uri {
		t.Fatalf("round trip mismatch: got %q want %q", out, uri)
	}
}

func TestEncryptTenantURIUsesRandomNonce(t *testing.T) {
	app := &application{config: Config{JWTSecret: "a-sufficiently-long-test-jwt-secret"}}
	first, err := app.encryptTenantURI("mongodb://localhost:27017")
	if err != nil {
		t.Fatalf("encrypt failed: %v", err)
	}
	second, err := app.encryptTenantURI("mongodb://localhost:27017")
	if err != nil {
		t.Fatalf("encrypt failed: %v", err)
	}
	if first == second {
		t.Fatal("identical ciphertexts for the same plaintext; nonce is not random")
	}
}

func TestDecryptTenantURIRejectsWrongKey(t *testing.T) {
	a := &application{config: Config{JWTSecret: "secret-a-secret-a-secret-a-secret"}}
	b := &application{config: Config{JWTSecret: "secret-b-secret-b-secret-b-secret"}}
	sealed, err := a.encryptTenantURI("mongodb://localhost:27017")
	if err != nil {
		t.Fatalf("encrypt failed: %v", err)
	}
	if _, err := b.decryptTenantURI(sealed); err == nil {
		t.Fatal("decrypting with a different JWT secret should fail the GCM tag")
	}
}

func TestDecryptTenantURIRejectsGarbage(t *testing.T) {
	app := &application{config: Config{JWTSecret: "a-sufficiently-long-test-jwt-secret"}}
	if _, err := app.decryptTenantURI("not-valid-base64!!"); err == nil {
		t.Fatal("invalid base64 should be rejected")
	}
	if _, err := app.decryptTenantURI("AAAA"); err == nil {
		t.Fatal("ciphertext shorter than the nonce should be rejected")
	}
}

func TestMongoURIHost(t *testing.T) {
	cases := map[string]string{
		"mongodb+srv://user:pass@cluster0.abcde.mongodb.net/db?x=1": "cluster0.abcde.mongodb.net",
		"mongodb://localhost:27017/?replicaSet=rs0":                 "localhost:27017",
		"mongodb://host1:27017,host2:27017/db":                      "host1:27017,host2:27017",
		"mongodb://u:p@shard.example.com":                           "shard.example.com",
	}
	for uri, want := range cases {
		if got := mongoURIHost(uri); got != want {
			t.Errorf("mongoURIHost(%q) = %q, want %q", uri, got, want)
		}
	}
}

func TestMongoURIDatabase(t *testing.T) {
	const fallback = "mstash"
	cases := map[string]string{
		"mongodb+srv://u:p@cluster0.net/orders?retryWrites=true": "orders",
		"mongodb://localhost:27017/?replicaSet=rs0":              fallback,
		"mongodb://localhost:27017":                              fallback,
		"mongodb://localhost:27017/":                             fallback,
		"mongodb+srv://u:p@cluster0.net/catalog":                 "catalog",
	}
	for uri, want := range cases {
		if got := mongoURIDatabase(uri, fallback); got != want {
			t.Errorf("mongoURIDatabase(%q) = %q, want %q", uri, got, want)
		}
	}
}

func TestValidTenantURI(t *testing.T) {
	valid := []string{"mongodb://localhost:27017", "mongodb+srv://u:p@cluster0.net/db"}
	for _, uri := range valid {
		if !validTenantURI(uri) {
			t.Errorf("validTenantURI(%q) = false, want true", uri)
		}
	}
	invalid := []string{"", "http://evil.example.com", "postgres://x", "mongo://x", "javascript:alert(1)"}
	for _, uri := range invalid {
		if validTenantURI(uri) {
			t.Errorf("validTenantURI(%q) = true, want false", uri)
		}
	}
}
