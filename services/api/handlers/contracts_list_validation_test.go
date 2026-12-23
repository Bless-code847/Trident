package handlers_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Depo-dev/trident/services/api/handlers"
)

// TestListContracts_RejectsInvalidParams covers issue #953: GET
// /v1/admin/contracts validates `limit` and unknown parameters the same way
// GET /v1/events does, instead of silently serving the default page size.
// Every case is rejected before any query is issued, so no database is needed.
func TestListContracts_RejectsInvalidParams(t *testing.T) {
	handler := handlers.ListContracts(handlers.ContractConfig{
		AdminKey: testContractsAdminKey,
		DB:       unconnectedPool(t),
	})

	cases := []struct {
		name      string
		query     string
		wantInMsg string
	}{
		{"zero limit", "limit=0", "limit"},
		{"limit above max", "limit=201", "limit"},
		{"far above max", "limit=500", "limit"},
		{"negative limit", "limit=-1", "limit"},
		{"non-numeric limit", "limit=abc", "limit"},
		{"unknown parameter", "limt=10", "limt"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/v1/admin/contracts?"+tc.query, nil)
			req.Header.Set("X-Admin-Key", testContractsAdminKey)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400", rec.Code)
			}
			var body struct {
				Error struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
				t.Fatalf("decode error body: %v", err)
			}
			if body.Error.Code != "INVALID_ARGUMENT" {
				t.Errorf("error.code = %q, want INVALID_ARGUMENT", body.Error.Code)
			}
			if !strings.Contains(body.Error.Message, tc.wantInMsg) {
				t.Errorf("error.message = %q, want it to mention %q", body.Error.Message, tc.wantInMsg)
			}
		})
	}
}
