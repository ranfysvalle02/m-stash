package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
)

// maxPushSliceCap bounds the retained length of an array after a capped push so
// a PATCH can never grow a record without limit; callers pick any 1..cap window.
const maxPushSliceCap = 1000

// resourcePatchInput is the closed set of partial-update verbs a caller may run
// against a record. Every verb is additive, data.*-scoped, and race-free: the
// server, not the client, owns the resulting Mongo update operator. There is no
// passthrough for raw update documents, so a caller can never inject operators
// like $where, $rename across fields, or touch system fields such as appId or
// namespaceId.
type resourcePatchInput struct {
	Op    string         `json:"op"`
	Field string         `json:"field"`
	By    json.Number    `json:"by"`
	Set   map[string]any `json:"set"`
	Unset []string       `json:"unset"`
	Value any            `json:"value"`
	Max   *int           `json:"max"`
}

// compile validates the verb and returns the server-owned Mongo update (a
// document or an aggregation pipeline for toggle), the canonical action name for
// the outbox event, and whether the verb is an increment (so the handler can map
// a non-numeric-field error to 409). It never returns a caller-controlled
// operator.
func (input *resourcePatchInput) compile() (any, string, bool, error) {
	now := time.Now().UTC()
	op := strings.ToLower(strings.TrimSpace(input.Op))
	switch op {
	case "increment":
		increment := resourceIncrementInput{Op: "increment", Field: input.Field, By: input.By}
		field, delta, err := increment.normalizeAndValidate()
		if err != nil {
			return nil, "", false, err
		}
		return bson.M{"$inc": bson.M{field: delta}, "$set": bson.M{"updatedAt": now}}, "increment", true, nil

	case "merge":
		if len(input.Set) == 0 {
			return nil, "", false, errors.New("merge requires a non-empty set object")
		}
		set := bson.M{"updatedAt": now}
		for path, value := range input.Set {
			if err := validateIncrementFieldPath(path); err != nil {
				return nil, "", false, errors.New("merge set keys must be data.* paths: " + path)
			}
			set[path] = value
		}
		return bson.M{"$set": set}, "merge", false, nil

	case "unset":
		if len(input.Unset) == 0 {
			return nil, "", false, errors.New("unset requires a non-empty list of data.* paths")
		}
		unset := bson.M{}
		for _, path := range input.Unset {
			if err := validateIncrementFieldPath(path); err != nil {
				return nil, "", false, errors.New("unset paths must be data.* paths: " + path)
			}
			unset[path] = ""
		}
		return bson.M{"$unset": unset, "$set": bson.M{"updatedAt": now}}, "unset", false, nil

	case "toggle":
		field, err := validatePatchField(input.Field)
		if err != nil {
			return nil, "", false, err
		}
		// Pipeline update so a missing or non-boolean field coerces to a boolean
		// and flips atomically in one round trip, with no read-modify-write race.
		pipeline := mongo.Pipeline{
			bson.D{{Key: "$set", Value: bson.D{{Key: field, Value: bson.D{{Key: "$not", Value: bson.A{bson.D{{Key: "$toBool", Value: "$" + field}}}}}}}}},
			bson.D{{Key: "$set", Value: bson.D{{Key: "updatedAt", Value: now}}}},
		}
		return pipeline, "toggle", false, nil

	case "addtoset":
		field, value, err := input.scalarField()
		if err != nil {
			return nil, "", false, err
		}
		return bson.M{"$addToSet": bson.M{field: value}, "$set": bson.M{"updatedAt": now}}, "addToSet", false, nil

	case "pull":
		field, value, err := input.scalarField()
		if err != nil {
			return nil, "", false, err
		}
		return bson.M{"$pull": bson.M{field: value}, "$set": bson.M{"updatedAt": now}}, "pull", false, nil

	case "push":
		field, value, err := input.scalarField()
		if err != nil {
			return nil, "", false, err
		}
		if input.Max == nil || *input.Max < 1 || *input.Max > maxPushSliceCap {
			return nil, "", false, errors.New("push requires max between 1 and 1000 to cap the array")
		}
		pushed := bson.M{"$each": bson.A{value}, "$slice": -*input.Max}
		return bson.M{"$push": bson.M{field: pushed}, "$set": bson.M{"updatedAt": now}}, "push", false, nil

	case "":
		return nil, "", false, errors.New("op is required")
	default:
		return nil, "", false, errors.New(`op must be one of increment, merge, unset, toggle, addToSet, pull, push`)
	}
}

// scalarField validates the target path and coerces the operand for the array
// verbs. The value must be a scalar so an array operator can never carry a query
// object (e.g. a $pull match document) that would widen the mutation.
func (input *resourcePatchInput) scalarField() (string, any, error) {
	field, err := validatePatchField(input.Field)
	if err != nil {
		return "", nil, err
	}
	value, err := scalarPatchValue(input.Value)
	if err != nil {
		return "", nil, err
	}
	return field, value, nil
}

// validatePatchField trims and enforces the data.* allowlist shared with $inc,
// returning the canonical field path.
func validatePatchField(field string) (string, error) {
	field = strings.TrimSpace(field)
	if err := validateIncrementFieldPath(field); err != nil {
		return "", err
	}
	return field, nil
}

// scalarPatchValue accepts only JSON scalars, rejecting objects and arrays so no
// value can smuggle a Mongo query/update operator into an array verb.
func scalarPatchValue(value any) (any, error) {
	switch value.(type) {
	case string, bool, float64, json.Number, int, int64:
		return value, nil
	case nil:
		return nil, errors.New("value is required and must be a string, number, or boolean")
	default:
		return nil, errors.New("value must be a string, number, or boolean")
	}
}

// patchEventData summarizes a partial update for the outbox event without ever
// echoing full record contents.
func patchEventData(action string, input *resourcePatchInput) bson.M {
	data := bson.M{"op": action}
	switch action {
	case "increment":
		data["field"] = strings.TrimSpace(input.Field)
	case "merge":
		data["fields"] = sortedMapKeys(input.Set)
	case "unset":
		data["fields"] = input.Unset
	case "toggle", "addToSet", "pull", "push":
		data["field"] = strings.TrimSpace(input.Field)
	}
	return data
}

func sortedMapKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	return keys
}

// upsertRequested reports whether a PUT asked to create-if-missing via ?upsert=1.
func upsertRequested(r *http.Request) bool {
	switch strings.ToLower(r.URL.Query().Get("upsert")) {
	case "1", "true", "yes":
		return true
	}
	return false
}
