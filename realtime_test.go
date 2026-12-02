package main

import (
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestNormalizeRealtimeChange(t *testing.T) {
	doc := &Resource{ID: bson.NewObjectID(), Type: "note", Slug: "n", Visibility: publicVisibility, NamespaceID: bson.NewObjectID(), AppID: bson.NewObjectID()}

	t.Run("insert becomes created", func(t *testing.T) {
		event, ok := normalizeRealtimeChange(realtimeChange{OperationType: "insert", FullDocument: doc})
		if !ok || event.Kind != "created" || event.Slug != "n" {
			t.Fatalf("insert -> %+v ok=%v", event, ok)
		}
	})
	t.Run("update and replace become updated", func(t *testing.T) {
		for _, op := range []string{"update", "replace"} {
			event, ok := normalizeRealtimeChange(realtimeChange{OperationType: op, FullDocument: doc})
			if !ok || event.Kind != "updated" {
				t.Fatalf("%s -> %+v ok=%v", op, event, ok)
			}
		}
	})
	t.Run("delete uses the pre-image and becomes removed", func(t *testing.T) {
		event, ok := normalizeRealtimeChange(realtimeChange{OperationType: "delete", FullDocumentBeforeChange: doc})
		if !ok || event.Kind != "removed" {
			t.Fatalf("delete -> %+v ok=%v", event, ok)
		}
	})
	t.Run("a delete without a pre-image is dropped, never leaking a bare id", func(t *testing.T) {
		if _, ok := normalizeRealtimeChange(realtimeChange{OperationType: "delete"}); ok {
			t.Fatal("delete with no pre-image must be dropped")
		}
	})
	t.Run("unknown operations are dropped", func(t *testing.T) {
		if _, ok := normalizeRealtimeChange(realtimeChange{OperationType: "drop"}); ok {
			t.Fatal("unknown operation must be dropped")
		}
	})
}

func TestShapePersonalStreamEvent(t *testing.T) {
	mine := bson.NewObjectID()
	other := bson.NewObjectID()

	// The owner sees every visibility within their own namespace.
	for _, vis := range []string{"private", authenticatedVisibility, publicVisibility} {
		event := realtimeEvent{Kind: "created", Visibility: vis, NamespaceID: mine}
		if shaped, ok := shapePersonalStreamEvent(event, mine); !ok || shaped.Kind != "created" {
			t.Fatalf("owner should see %s record: ok=%v", vis, ok)
		}
	}
	// Another namespace's events never reach them.
	if _, ok := shapePersonalStreamEvent(realtimeEvent{Kind: "created", NamespaceID: other}, mine); ok {
		t.Fatal("events from another namespace must be dropped")
	}
}

func TestShapeSharedStreamEvent(t *testing.T) {
	ns := bson.NewObjectID()

	t.Run("a privileged viewer sees everything in the namespace", func(t *testing.T) {
		event := realtimeEvent{Kind: "updated", Visibility: "private", NamespaceID: ns}
		if shaped, ok := shapeSharedStreamEvent(event, ns, true); !ok || shaped.Kind != "updated" {
			t.Fatalf("privileged viewer dropped a private event: ok=%v", ok)
		}
	})

	t.Run("a plain viewer sees authenticated and public records", func(t *testing.T) {
		for _, vis := range []string{authenticatedVisibility, publicVisibility} {
			event := realtimeEvent{Kind: "updated", Visibility: vis, NamespaceID: ns}
			if _, ok := shapeSharedStreamEvent(event, ns, false); !ok {
				t.Fatalf("plain viewer should see %s record", vis)
			}
		}
	})

	t.Run("an update out of view is rewritten to removed", func(t *testing.T) {
		event := realtimeEvent{Kind: "updated", Visibility: "private", NamespaceID: ns}
		shaped, ok := shapeSharedStreamEvent(event, ns, false)
		if !ok || shaped.Kind != "removed" {
			t.Fatalf("private update should become removed: %+v ok=%v", shaped, ok)
		}
	})

	t.Run("a private delete is dropped entirely", func(t *testing.T) {
		event := realtimeEvent{Kind: "removed", Visibility: "private", NamespaceID: ns}
		if _, ok := shapeSharedStreamEvent(event, ns, false); ok {
			t.Fatal("a private delete must never reach a plain viewer")
		}
	})

	t.Run("events from another namespace are dropped", func(t *testing.T) {
		event := realtimeEvent{Kind: "created", Visibility: publicVisibility, NamespaceID: bson.NewObjectID()}
		if _, ok := shapeSharedStreamEvent(event, ns, false); ok {
			t.Fatal("cross-namespace event must be dropped")
		}
	})
}
