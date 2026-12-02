package main

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

// member signs up a fresh app user and returns a browser carrying its app key
// and bearer token, ready to write personal records.
func (h *harness) member(pk, email, username string) *browser {
	h.t.Helper()
	b := h.browser()
	b.appKey = pk
	signup := b.do("POST", "/v1/auth/signup", map[string]any{"email": email, "password": "member-password-123", "username": username})
	expectStatus(h.t, "member signup", signup, http.StatusCreated)
	b.bearer = signup.json()["token"].(string)
	return b
}

// ownerBrowser signs in the sandbox's generated owner so a test can write shared
// (app-wide) records.
func (h *harness) ownerBrowser(sandbox *vibeSandbox) *browser {
	h.t.Helper()
	login := h.appLogin(sandbox.record.PublishableKey, sandbox.owner.Email, sandbox.owner.Password)
	expectStatus(h.t, "owner login", login, http.StatusOK)
	owner := h.browser()
	owner.appKey = sandbox.record.PublishableKey
	owner.bearer = login.json()["token"].(string)
	return owner
}

func TestIntegrationUpsertAndExtendedPatch(t *testing.T) {
	h := newHarness(t, nil)
	sandbox := h.vibeSandbox()
	member := h.member(sandbox.record.PublishableKey, "writer@example.com", "writer1")

	t.Run("PUT ?upsert=1 creates then replaces", func(t *testing.T) {
		create := member.do("PUT", "/v1/me/resources/note/noteone?upsert=1", map[string]any{
			"slug": "noteone", "title": "First", "visibility": "private", "data": map[string]any{"count": 1},
		})
		expectStatus(t, "upsert create", create, http.StatusOK)
		if create.data()["title"] != "First" {
			t.Fatalf("created record = %s", create.body)
		}
		replace := member.do("PUT", "/v1/me/resources/note/noteone?upsert=1", map[string]any{
			"slug": "noteone", "title": "Second", "visibility": "private", "data": map[string]any{"count": 9},
		})
		expectStatus(t, "upsert replace", replace, http.StatusOK)
		if replace.data()["title"] != "Second" {
			t.Fatalf("replaced record = %s", replace.body)
		}
		// A plain PUT without the flag still 404s when the record is missing.
		expectStatus(t, "plain PUT missing", member.do("PUT", "/v1/me/resources/note/ghostrec", map[string]any{
			"slug": "ghostrec", "title": "x", "visibility": "private", "data": map[string]any{},
		}), http.StatusNotFound)
	})

	t.Run("PATCH verbs mutate only data.* atomically", func(t *testing.T) {
		expectStatus(t, "seed", member.do("POST", "/v1/me/resources/task", map[string]any{
			"slug": "chore", "title": "Task", "visibility": "private",
			"data": map[string]any{"done": false, "votes": 1, "tags": []any{"a"}, "log": []any{}},
		}), http.StatusCreated)

		for _, tc := range []struct {
			label string
			body  map[string]any
		}{
			{"increment", map[string]any{"op": "increment", "field": "data.votes", "by": 2}},
			{"toggle", map[string]any{"op": "toggle", "field": "data.done"}},
			{"merge", map[string]any{"op": "merge", "set": map[string]any{"data.color": "blue"}}},
			{"addToSet", map[string]any{"op": "addToSet", "field": "data.tags", "value": "b"}},
			{"push", map[string]any{"op": "push", "field": "data.log", "value": "entry", "max": 5}},
			{"unset", map[string]any{"op": "unset", "unset": []any{"data.color"}}},
		} {
			expectStatus(t, tc.label, member.do("PATCH", "/v1/me/resources/task/chore", tc.body), http.StatusOK)
		}

		got := member.do("GET", "/v1/me/resources/task/chore", nil).data()["data"].(map[string]any)
		if got["done"] != true {
			t.Fatalf("toggle failed: %#v", got)
		}
		if toInt64(got["votes"]) != 3 {
			t.Fatalf("increment failed: %#v", got)
		}
		if _, present := got["color"]; present {
			t.Fatalf("unset failed: %#v", got)
		}
		tags, _ := got["tags"].([]any)
		if len(tags) != 2 {
			t.Fatalf("addToSet failed: %#v", got["tags"])
		}

		// The closed verb set refuses anything outside data.* or a raw operator.
		expectStatus(t, "patch non-data", member.do("PATCH", "/v1/me/resources/task/chore", map[string]any{
			"op": "merge", "set": map[string]any{"appId": "x"},
		}), http.StatusBadRequest)
		expectStatus(t, "patch unknown op", member.do("PATCH", "/v1/me/resources/task/chore", map[string]any{
			"op": "rename", "field": "data.x",
		}), http.StatusBadRequest)
	})
}

func TestIntegrationListQueryParams(t *testing.T) {
	h := newHarness(t, nil)
	sandbox := h.vibeSandbox()
	member := h.member(sandbox.record.PublishableKey, "lister@example.com", "lister1")

	for i, tc := range []struct {
		slug  string
		score int
	}{{"low", 10}, {"mid", 50}, {"high", 90}} {
		expectStatus(t, "seed", member.do("POST", "/v1/me/resources/score", map[string]any{
			"slug": tc.slug, "title": tc.slug, "visibility": "private",
			"data": map[string]any{"points": tc.score, "rank": i},
		}), http.StatusCreated)
	}

	t.Run("count", func(t *testing.T) {
		got := member.do("GET", "/v1/me/resources/score?count=1", nil)
		expectStatus(t, "count", got, http.StatusOK)
		if toInt64(got.data()["count"]) != 3 {
			t.Fatalf("count = %s", got.body)
		}
	})

	t.Run("filter over data.*", func(t *testing.T) {
		got := member.do("GET", "/v1/me/resources/score?filter="+url.QueryEscape(`{"data.points":{"$gte":50}}`), nil)
		expectStatus(t, "filter", got, http.StatusOK)
		list, _ := got.json()["data"].([]any)
		if len(list) != 2 {
			t.Fatalf("filter returned %d, want 2: %s", len(list), got.body)
		}
	})

	t.Run("sort and select projection", func(t *testing.T) {
		got := member.do("GET", "/v1/me/resources/score?sort=-data.points&select=data.points", nil)
		expectStatus(t, "sort", got, http.StatusOK)
		list, _ := got.json()["data"].([]any)
		if len(list) != 3 {
			t.Fatalf("sort returned %d: %s", len(list), got.body)
		}
		first := list[0].(map[string]any)
		if first["slug"] != "high" {
			t.Fatalf("descending sort put %v first", first["slug"])
		}
		// The opt-in projection surfaces the requested data.* field.
		data, _ := first["data"].(map[string]any)
		if toInt64(data["points"]) != 90 {
			t.Fatalf("select=data.points missing: %#v", first)
		}
	})

	t.Run("rejects a non-allowlisted filter", func(t *testing.T) {
		expectStatus(t, "unsafe filter", member.do("GET", "/v1/me/resources/score?filter="+url.QueryEscape(`{"$where":"1"}`), nil), http.StatusBadRequest)
	})
}

func TestIntegrationPublicFeedAndReactions(t *testing.T) {
	h := newHarness(t, nil)
	sandbox := h.vibeSandbox()
	pk := sandbox.record.PublishableKey

	author := h.member(pk, "author@example.com", "author1")
	expectStatus(t, "public personal record", author.do("POST", "/v1/me/resources/post", map[string]any{
		"slug": "hello", "title": "Hello world", "summary": "first post", "visibility": "public",
		"data": map[string]any{"body": "hi"},
	}), http.StatusCreated)
	// A private record by the same author must never surface in the feed.
	expectStatus(t, "private personal record", author.do("POST", "/v1/me/resources/post", map[string]any{
		"slug": "secret", "title": "Secret", "visibility": "private", "data": map[string]any{},
	}), http.StatusCreated)

	t.Run("feed lists public records anonymously with their author", func(t *testing.T) {
		anon := h.browser()
		anon.appKey = pk
		feed := anon.do("GET", "/v1/public/feed/post", nil)
		expectStatus(t, "feed", feed, http.StatusOK)
		items, _ := feed.json()["data"].([]any)
		if len(items) != 1 {
			t.Fatalf("feed returned %d items, want 1: %s", len(items), feed.body)
		}
		item := items[0].(map[string]any)
		if item["slug"] != "hello" {
			t.Fatalf("feed item = %#v", item)
		}
		authorInfo, _ := item["author"].(map[string]any)
		if authorInfo["slug"] != "author1" {
			t.Fatalf("feed author = %#v", authorInfo)
		}
	})

	t.Run("reactions are idempotent and counter-backed", func(t *testing.T) {
		owner := h.ownerBrowser(sandbox)
		expectStatus(t, "shared record", owner.do("POST", "/v1/shared/resources/track", map[string]any{
			"slug": "song", "title": "Song", "visibility": "public", "data": map[string]any{},
		}), http.StatusCreated)

		fan := h.member(pk, "fan@example.com", "fan1")
		first := fan.do("POST", "/v1/shared/resources/track/song/reactions/fire", nil)
		expectStatus(t, "react", first, http.StatusOK)
		if toInt64(first.data()["count"]) != 1 || first.data()["reacted"] != true {
			t.Fatalf("first reaction = %s", first.body)
		}
		// Reacting again with the same kind is a no-op: the counter stays at 1.
		again := fan.do("POST", "/v1/shared/resources/track/song/reactions/fire", nil)
		expectStatus(t, "react again", again, http.StatusOK)
		if toInt64(again.data()["count"]) != 1 {
			t.Fatalf("double reaction changed the count: %s", again.body)
		}
		// Removing it returns to 0 and is also idempotent.
		expectStatus(t, "unreact", fan.do("DELETE", "/v1/shared/resources/track/song/reactions/fire", nil), http.StatusOK)
		removedAgain := fan.do("DELETE", "/v1/shared/resources/track/song/reactions/fire", nil)
		expectStatus(t, "unreact again", removedAgain, http.StatusOK)
		if toInt64(removedAgain.data()["count"]) != 0 {
			t.Fatalf("unreact did not settle at 0: %s", removedAgain.body)
		}
	})
}

func TestIntegrationBuilderExportAndMongoStatus(t *testing.T) {
	h := newHarness(t, nil)
	sandbox := h.vibeSandbox()
	pk := sandbox.record.PublishableKey

	// Give the app some data to export.
	member := h.member(pk, "exp@example.com", "exp1")
	expectStatus(t, "seed record", member.do("POST", "/v1/me/resources/note", map[string]any{
		"slug": "keep", "title": "Keep me", "visibility": "private", "data": map[string]any{"n": 1},
	}), http.StatusCreated)

	builder := h.browser()
	builder.passwordBuilder("owner@example.com")
	claim := builder.do("POST", "/v1/builder/apps/claim", map[string]any{"publishableKey": pk, "claimToken": sandbox.claimToken})
	expectStatus(t, "claim", claim, http.StatusOK)
	appID := claim.data()["id"].(string)

	t.Run("mongo status is unconfigured by default", func(t *testing.T) {
		status := builder.do("GET", "/v1/builder/apps/"+appID+"/mongo", nil)
		expectStatus(t, "mongo status", status, http.StatusOK)
		if status.data()["configured"] != false {
			t.Fatalf("expected unconfigured BYO Atlas: %s", status.body)
		}
	})

	t.Run("a bad connection string is rejected", func(t *testing.T) {
		expectStatus(t, "bad uri", builder.do("PUT", "/v1/builder/apps/"+appID+"/mongo", map[string]any{
			"uri": "postgres://nope",
		}), http.StatusBadRequest)
	})

	t.Run("export streams a JSONL bundle of the owner's data", func(t *testing.T) {
		export := builder.do("GET", "/v1/builder/apps/"+appID+"/export", nil)
		expectStatus(t, "export", export, http.StatusOK)
		if ct := export.header.Get("Content-Type"); !strings.HasPrefix(ct, "application/x-ndjson") {
			t.Fatalf("export content-type = %q", ct)
		}
		lines := strings.Split(strings.TrimSpace(string(export.body)), "\n")
		foundNote := false
		for _, line := range lines {
			if strings.Contains(line, `"collection":"`+resourceCollectionName+`"`) && strings.Contains(line, "Keep me") {
				foundNote = true
			}
		}
		if !foundNote {
			t.Fatalf("export did not contain the seeded record:\n%s", export.body)
		}
	})

	t.Run("a stranger cannot export another builder's app", func(t *testing.T) {
		stranger := h.browser()
		stranger.passwordBuilder("stranger@example.com")
		expectStatus(t, "stranger export", stranger.do("GET", "/v1/builder/apps/"+appID+"/export", nil), http.StatusNotFound)
	})
}
