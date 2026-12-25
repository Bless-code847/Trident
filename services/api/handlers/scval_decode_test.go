package handlers

import (
	"testing"

	"github.com/stellar/go/xdr"
)

// ── 64-bit-and-wider integers are always JSON strings (#1008) ───────────────
//
// Mirrors crates/common/src/scval.rs's equivalent tests: the Go
// contract-call decoder (used by GET-style read calls) and the Rust indexer
// decoder (used for the event `data` field) must agree on the same XDR, so
// a client never sees the same logical field flip between a number and a
// string depending on which code path produced it.

func u64Val(n uint64) xdr.ScVal {
	v := xdr.Uint64(n)
	return xdr.ScVal{Type: xdr.ScValTypeScvU64, U64: &v}
}

func i64Val(n int64) xdr.ScVal {
	v := xdr.Int64(n)
	return xdr.ScVal{Type: xdr.ScValTypeScvI64, I64: &v}
}

func u128Val(v uint64) xdr.ScVal {
	// v is a uint64, so it always fits entirely in Lo; Hi is always 0 here
	// (a v >> 64 shift would be a vet error: the shift count equals the
	// full width of v's type).
	parts := xdr.UInt128Parts{Hi: 0, Lo: xdr.Uint64(v)}
	return xdr.ScVal{Type: xdr.ScValTypeScvU128, U128: &parts}
}

func TestDecodeScValJSON_U64AboveJSSafeInteger_IsAString(t *testing.T) {
	v := uint64(1) << 53
	got := decodeScValJSON(u64Val(v))
	want := "9007199254740992"
	if got != want {
		t.Errorf("want %q, got %v (%T)", want, got, got)
	}
}

func TestDecodeScValJSON_U64Max_IsAString(t *testing.T) {
	got := decodeScValJSON(u64Val(^uint64(0)))
	want := "18446744073709551615"
	if got != want {
		t.Errorf("want %q, got %v (%T)", want, got, got)
	}
}

func TestDecodeScValJSON_I64Min_IsAString(t *testing.T) {
	got := decodeScValJSON(i64Val(-9223372036854775808))
	want := "-9223372036854775808"
	if got != want {
		t.Errorf("want %q, got %v (%T)", want, got, got)
	}
}

func TestDecodeScValJSON_U128SmallValue_IsStillAString(t *testing.T) {
	// The rule is per-type, not per-value: a small U128 must still be a
	// string so a field's JSON type never depends on which value happens to
	// come through (issue #1008).
	got := decodeScValJSON(u128Val(7))
	want := "7"
	if got != want {
		t.Errorf("want %q, got %v (%T)", want, got, got)
	}
}

// ── ScMap keys: lossless when they'd collide as text (#1009) ────────────────

func symbolVal(s string) xdr.ScVal {
	sym := xdr.ScSymbol(s)
	return xdr.ScVal{Type: xdr.ScValTypeScvSymbol, Sym: &sym}
}

func stringVal(s string) xdr.ScVal {
	str := xdr.ScString(s)
	return xdr.ScVal{Type: xdr.ScValTypeScvString, Str: &str}
}

func u32Val(n uint32) xdr.ScVal {
	v := xdr.Uint32(n)
	return xdr.ScVal{Type: xdr.ScValTypeScvU32, U32: &v}
}

func mapOf(entries ...xdr.ScMapEntry) xdr.ScVal {
	m := xdr.ScMap(entries)
	mp := &m
	return xdr.ScVal{Type: xdr.ScValTypeScvMap, Map: &mp}
}

func TestDecodeScMap_OnlyUniqueSymbolKeys_RendersAsPlainObject(t *testing.T) {
	val := mapOf(
		xdr.ScMapEntry{Key: symbolVal("a"), Val: u32Val(1)},
		xdr.ScMapEntry{Key: symbolVal("b"), Val: u32Val(2)},
	)
	got, ok := decodeScValJSON(val).(map[string]any)
	if !ok {
		t.Fatalf("want map[string]any, got %T: %v", decodeScValJSON(val), decodeScValJSON(val))
	}
	if got["a"] != uint32(1) || got["b"] != uint32(2) {
		t.Errorf("unexpected object contents: %v", got)
	}
}

func TestDecodeScMap_SymbolAndStringKeyColliding_IsLossless(t *testing.T) {
	// Symbol("1") and String("1") both decode to the text "1": the old
	// implementation's array-only form didn't collide, but a hypothetical
	// object-always form would have silently dropped one entry. This pins
	// the lossless outcome either way.
	val := mapOf(
		xdr.ScMapEntry{Key: symbolVal("1"), Val: u32Val(10)},
		xdr.ScMapEntry{Key: stringVal("1"), Val: u32Val(20)},
	)
	got, ok := decodeScValJSON(val).([]map[string]any)
	if !ok {
		t.Fatalf("want []map[string]any (lossless form), got %T: %v", decodeScValJSON(val), decodeScValJSON(val))
	}
	if len(got) != 2 {
		t.Fatalf("both entries must survive, got %d entries: %v", len(got), got)
	}
	values := map[any]bool{}
	for _, e := range got {
		values[e["value"]] = true
	}
	if !values[uint32(10)] || !values[uint32(20)] {
		t.Errorf("missing expected values: %v", got)
	}
}

func TestDecodeScMap_NonSymbolNonStringKey_IsLossless(t *testing.T) {
	val := mapOf(xdr.ScMapEntry{Key: u32Val(1), Val: u32Val(99)})
	got, ok := decodeScValJSON(val).([]map[string]any)
	if !ok {
		t.Fatalf("want []map[string]any (lossless form), got %T: %v", decodeScValJSON(val), decodeScValJSON(val))
	}
	if len(got) != 1 {
		t.Fatalf("want 1 entry, got %d: %v", len(got), got)
	}
	if got[0]["key"] != uint32(1) || got[0]["value"] != uint32(99) {
		t.Errorf("unexpected entry: %v", got[0])
	}
}

func TestDecodeScMap_EmptyMap_IsAnEmptyObject(t *testing.T) {
	val := mapOf()
	got, ok := decodeScValJSON(val).(map[string]any)
	if !ok {
		t.Fatalf("want map[string]any for an empty map, got %T: %v", decodeScValJSON(val), decodeScValJSON(val))
	}
	if len(got) != 0 {
		t.Errorf("want an empty object, got %v", got)
	}
}
