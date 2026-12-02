package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// patchFrom builds a resourcePatchInput from a JSON body exactly as the handler
// would decode it, so the tests exercise the real json.Number coercion.
func patchFrom(t *testing.T, body string) *resourcePatchInput {
	t.Helper()
	var input resourcePatchInput
	decoder := json.NewDecoder(strings.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(&input); err != nil {
		t.Fatalf("decode %q: %v", body, err)
	}
	return &input
}

func TestResourcePatchCompileIncrement(t *testing.T) {
	update, action, isIncrement, err := patchFrom(t, `{"op":"increment","field":"data.likes","by":2}`).compile()
	if err != nil {
		t.Fatalf("increment rejected: %v", err)
	}
	if action != "increment" || !isIncrement {
		t.Fatalf("action=%q isIncrement=%v", action, isIncrement)
	}
	doc := update.(bson.M)
	inc := doc["$inc"].(bson.M)
	if inc["data.likes"].(int64) != 2 {
		t.Fatalf("$inc = %#v", inc)
	}
}

func TestResourcePatchCompileMerge(t *testing.T) {
	update, action, _, err := patchFrom(t, `{"op":"merge","set":{"data.city":"NYC","data.zip":"10001"}}`).compile()
	if err != nil {
		t.Fatalf("merge rejected: %v", err)
	}
	if action != "merge" {
		t.Fatalf("action = %q", action)
	}
	set := update.(bson.M)["$set"].(bson.M)
	if set["data.city"] != "NYC" || set["data.zip"] != "10001" {
		t.Fatalf("$set = %#v", set)
	}
	if _, ok := set["updatedAt"]; !ok {
		t.Fatal("merge must stamp updatedAt")
	}
}

func TestResourcePatchCompileMergeRejectsNonDataKeys(t *testing.T) {
	if _, _, _, err := patchFrom(t, `{"op":"merge","set":{"appId":"x"}}`).compile(); err == nil {
		t.Fatal("merge into a non-data path must be rejected")
	}
	if _, _, _, err := patchFrom(t, `{"op":"merge","set":{}}`).compile(); err == nil {
		t.Fatal("empty merge set must be rejected")
	}
}

func TestResourcePatchCompileUnset(t *testing.T) {
	update, action, _, err := patchFrom(t, `{"op":"unset","unset":["data.draft"]}`).compile()
	if err != nil {
		t.Fatalf("unset rejected: %v", err)
	}
	if action != "unset" {
		t.Fatalf("action = %q", action)
	}
	if _, ok := update.(bson.M)["$unset"].(bson.M)["data.draft"]; !ok {
		t.Fatalf("$unset = %#v", update)
	}
}

func TestResourcePatchCompileToggleIsPipeline(t *testing.T) {
	update, action, _, err := patchFrom(t, `{"op":"toggle","field":"data.done"}`).compile()
	if err != nil {
		t.Fatalf("toggle rejected: %v", err)
	}
	if action != "toggle" {
		t.Fatalf("action = %q", action)
	}
	if _, ok := update.(mongo.Pipeline); !ok {
		t.Fatalf("toggle must compile to a pipeline, got %T", update)
	}
}

func TestResourcePatchCompileArrayVerbs(t *testing.T) {
	for _, tc := range []struct{ body, op, key string }{
		{`{"op":"addToSet","field":"data.tags","value":"go"}`, "addToSet", "$addToSet"},
		{`{"op":"pull","field":"data.tags","value":"go"}`, "pull", "$pull"},
	} {
		update, action, _, err := patchFrom(t, tc.body).compile()
		if err != nil {
			t.Fatalf("%s rejected: %v", tc.op, err)
		}
		if action != tc.op {
			t.Fatalf("action = %q want %q", action, tc.op)
		}
		if _, ok := update.(bson.M)[tc.key]; !ok {
			t.Fatalf("%s missing %s: %#v", tc.op, tc.key, update)
		}
	}
}

func TestResourcePatchCompilePushCapsSlice(t *testing.T) {
	update, action, _, err := patchFrom(t, `{"op":"push","field":"data.log","value":"entry","max":50}`).compile()
	if err != nil {
		t.Fatalf("push rejected: %v", err)
	}
	if action != "push" {
		t.Fatalf("action = %q", action)
	}
	pushed := update.(bson.M)["$push"].(bson.M)["data.log"].(bson.M)
	if pushed["$slice"].(int) != -50 {
		t.Fatalf("$slice = %#v (want -50)", pushed["$slice"])
	}
}

func TestResourcePatchCompilePushRequiresValidMax(t *testing.T) {
	for _, body := range []string{
		`{"op":"push","field":"data.log","value":"x"}`,
		`{"op":"push","field":"data.log","value":"x","max":0}`,
		`{"op":"push","field":"data.log","value":"x","max":1001}`,
	} {
		if _, _, _, err := patchFrom(t, body).compile(); err == nil {
			t.Fatalf("push with bad max accepted: %q", body)
		}
	}
}

func TestResourcePatchCompileRejectsNonScalarArrayValue(t *testing.T) {
	for _, body := range []string{
		`{"op":"addToSet","field":"data.tags","value":{"$gt":1}}`,
		`{"op":"pull","field":"data.tags","value":["a","b"]}`,
		`{"op":"push","field":"data.log","value":{"nested":true},"max":5}`,
	} {
		if _, _, _, err := patchFrom(t, body).compile(); err == nil {
			t.Fatalf("non-scalar array value accepted: %q", body)
		}
	}
}

func TestResourcePatchCompileRejectsUnknownOp(t *testing.T) {
	if _, _, _, err := patchFrom(t, `{"op":"rename","field":"data.x"}`).compile(); err == nil {
		t.Fatal("unknown op must be rejected")
	}
	if _, _, _, err := patchFrom(t, `{"field":"data.x"}`).compile(); err == nil {
		t.Fatal("missing op must be rejected")
	}
}

func TestUpsertRequested(t *testing.T) {
	for _, q := range []string{"upsert=1", "upsert=true", "upsert=yes"} {
		if !upsertRequested(httptest.NewRequest("PUT", "/x?"+q, nil)) {
			t.Errorf("upsertRequested(%q) = false, want true", q)
		}
	}
	for _, q := range []string{"", "upsert=0", "upsert=false", "upsert=maybe"} {
		if upsertRequested(httptest.NewRequest("PUT", "/x?"+q, nil)) {
			t.Errorf("upsertRequested(%q) = true, want false", q)
		}
	}
}
