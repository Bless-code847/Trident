package handlers_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Depo-dev/trident/services/api/handlers"
)

const testBackfillAdminKey = "test-admin-key-for-backfill-jobs"

func newBackfillRequest(method, target, body string) *http.Request {
	var req *http.Request
	if body != "" {
		req = httptest.NewRequest(method, target, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	} else {
		req = httptest.NewRequest(method, target, nil)
	}
	req.Header.Set("X-Admin-Key", testBackfillAdminKey)
	return req
}

// TestCreateBackfillJob_MissingAdminKey_Returns401 is the same auth
// contract every other admin endpoint has.
func TestCreateBackfillJob_MissingAdminKey_Returns401(t *testing.T) {
	pool := connectRealTestDB(t)
	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.CreateBackfillJob(cfg)

	req := httptest.NewRequest(http.MethodPost, "/v1/admin/backfill-jobs", strings.NewReader(`{}`))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}

// TestCreateBackfillJob_ValidationErrors covers the issue's explicit
// "validation errors" acceptance criterion: a malformed range, a missing
// reason, and a range exceeding the configured maximum span are all
// rejected with 400 before anything touches the database.
func TestCreateBackfillJob_ValidationErrors(t *testing.T) {
	pool := connectRealTestDB(t)
	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.CreateBackfillJob(cfg)

	cases := []struct {
		name string
		body string
	}{
		{"missing network", `{"fromLedger": 1, "toLedger": 10, "reason": "x"}`},
		{"missing reason", `{"fromLedger": 1, "toLedger": 10, "network": "testnet"}`},
		{"from greater than to", `{"fromLedger": 100, "toLedger": 10, "network": "testnet", "reason": "x"}`},
		{"negative ledger", `{"fromLedger": -1, "toLedger": 10, "network": "testnet", "reason": "x"}`},
		{"span exceeds max", fmt.Sprintf(`{"fromLedger": 1, "toLedger": %d, "network": "testnet", "reason": "x"}`, 1_000_000)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := newBackfillRequest(http.MethodPost, "/v1/admin/backfill-jobs", tc.body)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400, body = %s", rec.Code, rec.Body.String())
			}
		})
	}
}

// TestCreateBackfillJob_RejectsOverlap is the "overlap handling"
// acceptance criterion: a second request whose range overlaps an existing
// pending job for the same network is rejected with 409, not merged.
func TestCreateBackfillJob_RejectsOverlap(t *testing.T) {
	pool := connectRealTestDB(t)
	ctx := t.Context()
	network := fmt.Sprintf("backfilltest-%d", time.Now().UnixNano())

	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.CreateBackfillJob(cfg)

	t.Cleanup(func() {
		_, _ = pool.Exec(t.Context(), `DELETE FROM backfill_jobs WHERE network = $1`, network)
	})

	body := fmt.Sprintf(`{"fromLedger": 1, "toLedger": 100, "network": %q, "reason": "first"}`, network)
	req := newBackfillRequest(http.MethodPost, "/v1/admin/backfill-jobs", body)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("first create status = %d, body = %s", rec.Code, rec.Body.String())
	}

	// Overlaps [1,100] at ledger 50.
	overlapping := fmt.Sprintf(`{"fromLedger": 50, "toLedger": 200, "network": %q, "reason": "second"}`, network)
	req2 := newBackfillRequest(http.MethodPost, "/v1/admin/backfill-jobs", overlapping)
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusConflict {
		t.Fatalf("overlapping create status = %d, want 409, body = %s", rec2.Code, rec2.Body.String())
	}

	// Confirm it wasn't merged: still exactly one row for this network.
	var count int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM backfill_jobs WHERE network = $1`, network).Scan(&count); err != nil {
		t.Fatalf("count rows: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected exactly 1 row for %s, got %d", network, count)
	}
}

// TestRetryBackfillJob_RetriesFailedJob is the "retry of a failed job"
// acceptance criterion.
func TestRetryBackfillJob_RetriesFailedJob(t *testing.T) {
	pool := connectRealTestDB(t)
	ctx := t.Context()
	network := fmt.Sprintf("backfilltest-%d", time.Now().UnixNano())

	var id string
	if err := pool.QueryRow(ctx,
		`INSERT INTO backfill_jobs (from_ledger, to_ledger, network, status, error)
		 VALUES (1, 100, $1, 'failed', 'rpc timeout') RETURNING id`,
		network,
	).Scan(&id); err != nil {
		t.Fatalf("insert failed job: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(t.Context(), `DELETE FROM backfill_jobs WHERE network = $1`, network)
	})

	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.RetryBackfillJob(cfg)

	req := newBackfillRequest(http.MethodPost, "/v1/admin/backfill-jobs/"+id+"/retry", "")
	req.SetPathValue("id", id)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200, body = %s", rec.Code, rec.Body.String())
	}

	var resp handlers.BackfillJobResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.Status != "pending" {
		t.Fatalf("status = %q, want pending", resp.Status)
	}
	if resp.Error != nil {
		t.Fatalf("expected error to be cleared, got %v", *resp.Error)
	}
}

// TestRetryBackfillJob_FreshRunningJobRejected is the "retry of a fresh
// running job rejected" acceptance criterion: a job claimed within the
// lease window must not be retried out from under a worker that may still
// be making progress on it.
func TestRetryBackfillJob_FreshRunningJobRejected(t *testing.T) {
	pool := connectRealTestDB(t)
	ctx := t.Context()
	network := fmt.Sprintf("backfilltest-%d", time.Now().UnixNano())

	var id string
	if err := pool.QueryRow(ctx,
		`INSERT INTO backfill_jobs (from_ledger, to_ledger, network, status, claimed_at)
		 VALUES (1, 100, $1, 'running', NOW()) RETURNING id`,
		network,
	).Scan(&id); err != nil {
		t.Fatalf("insert running job: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(t.Context(), `DELETE FROM backfill_jobs WHERE network = $1`, network)
	})

	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.RetryBackfillJob(cfg)

	req := newBackfillRequest(http.MethodPost, "/v1/admin/backfill-jobs/"+id+"/retry", "")
	req.SetPathValue("id", id)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 for a job still within its lease, body = %s", rec.Code, rec.Body.String())
	}
}

// TestRetryBackfillJob_StaleRunningJobRetried: a running job claimed longer
// ago than the lease window IS eligible for retry.
func TestRetryBackfillJob_StaleRunningJobRetried(t *testing.T) {
	pool := connectRealTestDB(t)
	ctx := t.Context()
	network := fmt.Sprintf("backfilltest-%d", time.Now().UnixNano())

	var id string
	if err := pool.QueryRow(ctx,
		`INSERT INTO backfill_jobs (from_ledger, to_ledger, network, status, claimed_at)
		 VALUES (1, 100, $1, 'running', NOW() - INTERVAL '1 hour') RETURNING id`,
		network,
	).Scan(&id); err != nil {
		t.Fatalf("insert stale running job: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(t.Context(), `DELETE FROM backfill_jobs WHERE network = $1`, network)
	})

	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.RetryBackfillJob(cfg)

	req := newBackfillRequest(http.MethodPost, "/v1/admin/backfill-jobs/"+id+"/retry", "")
	req.SetPathValue("id", id)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 for a job past its lease, body = %s", rec.Code, rec.Body.String())
	}
}

// TestListBackfillJobs_FiltersByStatusAndNetwork exercises the list
// endpoint's query-param filtering.
func TestListBackfillJobs_FiltersByStatusAndNetwork(t *testing.T) {
	pool := connectRealTestDB(t)
	ctx := t.Context()
	network := fmt.Sprintf("backfilltest-%d", time.Now().UnixNano())

	for _, status := range []string{"pending", "done"} {
		if _, err := pool.Exec(ctx,
			`INSERT INTO backfill_jobs (from_ledger, to_ledger, network, status) VALUES (1, 10, $1, $2)`,
			network, status,
		); err != nil {
			t.Fatalf("insert %s job: %v", status, err)
		}
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(t.Context(), `DELETE FROM backfill_jobs WHERE network = $1`, network)
	})

	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.ListBackfillJobs(cfg)

	req := newBackfillRequest(http.MethodGet, fmt.Sprintf("/v1/admin/backfill-jobs?status=pending&network=%s", network), "")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var resp handlers.ListBackfillJobsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(resp.Jobs) != 1 || resp.Jobs[0].Status != "pending" {
		t.Fatalf("expected exactly 1 pending job, got %+v", resp.Jobs)
	}
}

// TestListBackfillJobs_RejectsUnknownStatus is a basic validation check for
// the list endpoint's status filter.
func TestListBackfillJobs_RejectsUnknownStatus(t *testing.T) {
	pool := connectRealTestDB(t)
	cfg := handlers.AdminConfig{AdminKey: testBackfillAdminKey, DB: pool}
	handler := handlers.ListBackfillJobs(cfg)

	req := newBackfillRequest(http.MethodGet, "/v1/admin/backfill-jobs?status=bogus", "")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}
