package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/Depo-dev/trident/services/api/cursor"
	"github.com/Depo-dev/trident/services/api/internal/httputil"
	"github.com/Depo-dev/trident/services/api/middleware"
	"github.com/Depo-dev/trident/services/api/validation"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// backfillJobLeaseMinutes bounds how long a claimed ("running") job is given
// before it is considered stale and eligible for retry. There is no
// heartbeat from crates/backfill workers back to this table, so "stale"
// here means "claimed longer ago than any real range this size should take"
// rather than a true liveness signal (issue #1024). 30 minutes comfortably
// covers GAP_SCAN_MAX_PER_RUN's largest configured span against real RPC
// latency; an operator who knows a specific job is still legitimately
// running should not retry it.
const backfillJobLeaseMinutes = 30

// backfillJobMaxSpanLedgers bounds the ledger range a single enqueued job
// may cover, so a mistyped range doesn't silently queue a multi-day backfill
// (issue #1024). Matches GAP_SCAN_MAX_PER_RUN's order of magnitude.
const backfillJobMaxSpanLedgers = 100_000

// BackfillJobResponse is the JSON representation of a backfill_jobs row.
type BackfillJobResponse struct {
	ID          string  `json:"id"`
	FromLedger  int64   `json:"from_ledger"`
	ToLedger    int64   `json:"to_ledger"`
	Network     string  `json:"network"`
	Status      string  `json:"status"`
	Reason      *string `json:"reason"`
	ClaimedAt   *string `json:"claimed_at"`
	CompletedAt *string `json:"completed_at"`
	Error       *string `json:"error"`
	CreatedAt   string  `json:"created_at"`
}

// ListBackfillJobsResponse is the response for GET /v1/admin/backfill-jobs —
// the same has_more/next_cursor envelope as ListContractsResponse (issue
// #220); next_cursor carries no `omitempty` for the same reason documented
// there.
type ListBackfillJobsResponse struct {
	Jobs       []BackfillJobResponse `json:"jobs"`
	HasMore    bool                  `json:"has_more"`
	NextCursor *string               `json:"next_cursor"`
}

const (
	backfillJobsListDefaultLimit = 50
	backfillJobsListMaxLimit     = 200
)

var backfillJobValidStatuses = map[string]bool{
	"pending": true,
	"running": true,
	"done":    true,
	"failed":  true,
}

func scanBackfillJobRow(row interface {
	Scan(dest ...any) error
}) (BackfillJobResponse, error) {
	var j BackfillJobResponse
	var createdAt time.Time
	var claimedAt, completedAt *time.Time
	if err := row.Scan(&j.ID, &j.FromLedger, &j.ToLedger, &j.Network, &j.Status,
		&j.Reason, &claimedAt, &completedAt, &j.Error, &createdAt); err != nil {
		return j, err
	}
	j.CreatedAt = createdAt.UTC().Format(time.RFC3339)
	if claimedAt != nil {
		s := claimedAt.UTC().Format(time.RFC3339)
		j.ClaimedAt = &s
	}
	if completedAt != nil {
		s := completedAt.UTC().Format(time.RFC3339)
		j.CompletedAt = &s
	}
	return j, nil
}

// ListBackfillJobs handles GET /v1/admin/backfill-jobs.
// Admin-auth required. Keyset-paginated, optionally filtered by status/network.
func ListBackfillJobs(cfg AdminConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if cfg.AdminKey == "" || cfg.DB == nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusServiceUnavailable, httputil.UNAVAILABLE, "admin backfill-jobs endpoint is not configured")
			return
		}
		if !validAdminKey(cfg.AdminKey, r.Header.Get("X-Admin-Key")) {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusUnauthorized, httputil.UNAUTHORIZED, "invalid or missing admin key")
			return
		}

		q := r.URL.Query()
		if verr := validation.RejectUnknownParams(q, "status", "network", "cursor", "limit"); verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		status := q.Get("status")
		if status != "" && !backfillJobValidStatuses[status] {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "status must be one of pending, running, done, failed")
			return
		}
		network := q.Get("network")

		limit64, verr := validation.ValidateLimit("limit", q.Get("limit"), 1, backfillJobsListMaxLimit, backfillJobsListDefaultLimit)
		if verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}
		limit := int(limit64)

		// Opaque keyset cursor on id, same pattern as ListContracts.
		var cursorID *string
		if raw := q.Get("cursor"); raw != "" {
			decoded, err := cursor.Decode(raw)
			if err != nil {
				httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "cursor is not a valid pagination cursor")
				return
			}
			cursorID = &decoded
		}

		ctx, cancel := context.WithTimeout(r.Context(), adminStatsTimeout)
		defer cancel()

		query := `SELECT id, from_ledger, to_ledger, network, status, reason, claimed_at, completed_at, error, created_at
				  FROM backfill_jobs
				  WHERE ($1::uuid IS NULL OR id > $1::uuid)
				    AND ($2::text IS NULL OR status = $2)
				    AND ($3::text IS NULL OR network = $3)
				  ORDER BY id ASC
				  LIMIT $4`

		var statusArg, networkArg *string
		if status != "" {
			statusArg = &status
		}
		if network != "" {
			networkArg = &network
		}

		rows, err := cfg.DB.Query(ctx, query, cursorID, statusArg, networkArg, limit+1)
		if err != nil {
			slog.ErrorContext(r.Context(), "failed to list backfill jobs", "err", err)
			httputil.WriteErrorCtx(r.Context(), w, http.StatusInternalServerError, httputil.INTERNAL, "failed to list backfill jobs")
			return
		}
		defer rows.Close()

		jobs := make([]BackfillJobResponse, 0, limit)
		for rows.Next() {
			j, err := scanBackfillJobRow(rows)
			if err != nil {
				slog.ErrorContext(r.Context(), "failed to scan backfill job row", "err", err)
				httputil.WriteErrorCtx(r.Context(), w, http.StatusInternalServerError, httputil.INTERNAL, "scan error")
				return
			}
			jobs = append(jobs, j)
		}

		hasMore := len(jobs) > limit
		var nextCursor *string
		if hasMore {
			encoded := cursor.Encode(jobs[limit-1].ID)
			nextCursor = &encoded
			jobs = jobs[:limit]
		}

		writeJSON(w, http.StatusOK, ListBackfillJobsResponse{
			Jobs:       jobs,
			HasMore:    hasMore,
			NextCursor: nextCursor,
		})
	}
}

// CreateBackfillJobRequest is the JSON body for POST /v1/admin/backfill-jobs.
type CreateBackfillJobRequest struct {
	FromLedger int64  `json:"fromLedger"`
	ToLedger   int64  `json:"toLedger"`
	Network    string `json:"network"`
	Reason     string `json:"reason"`
}

// CreateBackfillJob handles POST /v1/admin/backfill-jobs.
//
// Admin-auth required. Validates the requested range (from <= to, within
// backfillJobMaxSpanLedgers, not above the indexed tip from ledger_metadata)
// and rejects — rather than merges — any overlap with an existing
// pending/running job for the same network: uq_backfill_jobs_pending_range
// (migration 0032) already enforces this at the DB layer for an exact
// duplicate range, but a *partially* overlapping range would not violate
// that unique index, so it's checked explicitly here too.
//
// Does not check against an RPC retention floor (the issue's "not below the
// RPC retention floor unless a historical source is configured" criterion):
// this codebase has no existing concept of a configured historical RPC
// source distinct from STELLAR_RPC_URL, so that check is left as a caveat —
// see the PR body.
func CreateBackfillJob(cfg AdminConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if cfg.AdminKey == "" || cfg.DB == nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusServiceUnavailable, httputil.UNAVAILABLE, "admin backfill-jobs endpoint is not configured")
			return
		}
		if !validAdminKey(cfg.AdminKey, r.Header.Get("X-Admin-Key")) {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusUnauthorized, httputil.UNAUTHORIZED, "invalid or missing admin key")
			return
		}

		var req CreateBackfillJobRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			if middleware.IsBodyTooLarge(err) {
				middleware.WriteBodyTooLarge(w, r)
				return
			}
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "invalid request body")
			return
		}

		if req.Network == "" {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "network is required")
			return
		}
		if err := validation.ValidateNetworkValue(req.Network); err != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, err.Error())
			return
		}
		if req.Reason == "" {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "reason is required")
			return
		}
		if req.FromLedger < 0 || req.ToLedger < 0 {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "fromLedger and toLedger must be non-negative")
			return
		}
		if req.FromLedger > req.ToLedger {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "fromLedger must be <= toLedger")
			return
		}
		if req.ToLedger-req.FromLedger > backfillJobMaxSpanLedgers {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "range exceeds the maximum allowed span for a single backfill job")
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), adminStatsTimeout)
		defer cancel()

		var tip *int64
		if err := cfg.DB.QueryRow(ctx, `SELECT MAX(ledger_sequence) FROM ledger_metadata`).Scan(&tip); err != nil {
			slog.ErrorContext(r.Context(), "failed to read indexed tip", "err", err)
			httputil.WriteErrorCtx(r.Context(), w, http.StatusInternalServerError, httputil.INTERNAL, "failed to read indexed tip")
			return
		}
		if tip != nil && req.ToLedger > *tip {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "toLedger is above the indexed tip")
			return
		}

		// Reject (don't merge) any pending/running job for this network whose
		// range overlaps the requested one. uq_backfill_jobs_pending_range
		// only catches an exact duplicate (network, from_ledger, to_ledger);
		// a partial overlap needs an explicit range-intersection check.
		var overlapID string
		err := cfg.DB.QueryRow(ctx,
			`SELECT id FROM backfill_jobs
			 WHERE network = $1 AND status IN ('pending', 'running')
			   AND from_ledger <= $3 AND to_ledger >= $2
			 LIMIT 1`,
			req.Network, req.FromLedger, req.ToLedger,
		).Scan(&overlapID)
		if err == nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusConflict, httputil.CONFLICT, "an existing pending or running job already covers an overlapping range")
			return
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			slog.ErrorContext(r.Context(), "failed to check backfill job overlap", "err", err)
			httputil.WriteErrorCtx(r.Context(), w, http.StatusInternalServerError, httputil.INTERNAL, "failed to check for an overlapping job")
			return
		}

		row := cfg.DB.QueryRow(ctx,
			`INSERT INTO backfill_jobs (from_ledger, to_ledger, network, reason)
			 VALUES ($1, $2, $3, $4)
			 RETURNING id, from_ledger, to_ledger, network, status, reason, claimed_at, completed_at, error, created_at`,
			req.FromLedger, req.ToLedger, req.Network, req.Reason,
		)
		job, err := scanBackfillJobRow(row)
		if err != nil {
			slog.ErrorContext(r.Context(), "failed to create backfill job", "err", err)
			httputil.WriteErrorCtx(r.Context(), w, http.StatusInternalServerError, httputil.INTERNAL, "failed to create backfill job")
			return
		}

		writeJSON(w, http.StatusCreated, job)
	}
}

// RetryBackfillJob handles POST /v1/admin/backfill-jobs/{id}/retry.
//
// Admin-auth required. Resets a `failed` job to `pending` so a worker
// re-claims it, or a `running` job whose claimed_at is older than
// backfillJobLeaseMinutes (the only "running" case this treats as safe to
// retry — a freshly claimed job is still presumed to be making progress).
func RetryBackfillJob(cfg AdminConfig) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if cfg.AdminKey == "" || cfg.DB == nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusServiceUnavailable, httputil.UNAVAILABLE, "admin backfill-jobs endpoint is not configured")
			return
		}
		if !validAdminKey(cfg.AdminKey, r.Header.Get("X-Admin-Key")) {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusUnauthorized, httputil.UNAUTHORIZED, "invalid or missing admin key")
			return
		}

		idStr := r.PathValue("id")
		if verr := validation.ValidateUUID("id", idStr); verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}
		id, err := uuid.Parse(idStr)
		if err != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, "id must be a valid UUID")
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), adminStatsTimeout)
		defer cancel()

		row := cfg.DB.QueryRow(ctx,
			`UPDATE backfill_jobs
			 SET status = 'pending', claimed_at = NULL, completed_at = NULL, error = NULL
			 WHERE id = $1
			   AND (
			     status = 'failed'
			     OR (status = 'running' AND claimed_at < NOW() - make_interval(mins => $2::int))
			   )
			 RETURNING id, from_ledger, to_ledger, network, status, reason, claimed_at, completed_at, error, created_at`,
			id, backfillJobLeaseMinutes,
		)
		job, err := scanBackfillJobRow(row)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				// Either the job doesn't exist, or it exists but is in a
				// state this endpoint refuses to retry (pending, done, or a
				// running job still within its lease) — same 409 either way
				// rather than leaking existence of a job the caller may not
				// otherwise be able to see without a status filter match.
				httputil.WriteErrorCtx(r.Context(), w, http.StatusConflict, httputil.CONFLICT, "job not found, or not eligible for retry (must be failed, or running past its lease)")
				return
			}
			slog.ErrorContext(r.Context(), "failed to retry backfill job", "err", err)
			httputil.WriteErrorCtx(r.Context(), w, http.StatusInternalServerError, httputil.INTERNAL, "failed to retry backfill job")
			return
		}

		writeJSON(w, http.StatusOK, job)
	}
}
