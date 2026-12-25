package middleware

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Depo-dev/trident/services/api/internal/metrics"
	"github.com/alicebob/miniredis/v2"
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/redis/go-redis/v9"
)

// scriptedKeyDB answers the api_keys lookup with a fixed id/network/expiry or
// a fixed error.
type scriptedKeyDB struct {
	err            error
	expiresAt      *time.Time
	allowedOrigins []string
}

func (d *scriptedKeyDB) QueryRow(_ context.Context, _ string, _ ...any) pgx.Row {
	return scriptedKeyRow{d}
}

type scriptedKeyRow struct{ d *scriptedKeyDB }

func (r scriptedKeyRow) Scan(dest ...any) error {
	if r.d.err != nil {
		return r.d.err
	}
	*dest[0].(*string) = "44444444-4444-4444-4444-444444444444"
	*dest[1].(*string) = "testnet"
	if len(dest) > 2 {
		*dest[2].(**time.Time) = r.d.expiresAt
	}
	if len(dest) > 3 {
		*dest[3].(*[]string) = r.d.allowedOrigins
	}
	return nil
}

func serveAuth(cfg DBAuthConfig) *httptest.ResponseRecorder {
	return serveAuthWithOrigin(cfg, "")
}

func serveAuthWithOrigin(cfg DBAuthConfig, origin string) *httptest.ResponseRecorder {
	h := NewDBAuth(cfg)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequest(http.MethodGet, "/v1/events", nil)
	req.Header.Set("X-API-Key", "some-key")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode error body %q: %v", rec.Body.String(), err)
	}
	return body.Error.Code
}

// Issue #751: an infrastructure failure on the key lookup is a 503 the SDKs
// retry, not a 401 they surface as "invalid API key".
func TestNewDBAuth_DBTimeoutReturns503WithRetryAfter(t *testing.T) {
	before := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("unavailable"))

	rec := serveAuth(DBAuthConfig{DB: &scriptedKeyDB{err: context.DeadlineExceeded}})

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Error("missing Retry-After header")
	}
	if got := errCode(t, rec); got != "UNAVAILABLE" {
		t.Errorf("error code = %q, want UNAVAILABLE", got)
	}
	if got := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("unavailable")) - before; got != 1 {
		t.Errorf("unavailable counter delta = %v, want 1", got)
	}
}

func TestNewDBAuth_DBNoRowsReturns401(t *testing.T) {
	before := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("not_found"))
	unavailBefore := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("unavailable"))

	rec := serveAuth(DBAuthConfig{DB: &scriptedKeyDB{err: pgx.ErrNoRows}})

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
	if got := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("not_found")) - before; got != 1 {
		t.Errorf("not_found counter delta = %v, want 1", got)
	}
	if got := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("unavailable")) - unavailBefore; got != 0 {
		t.Errorf("unavailable counter moved by %v on a plain not-found", got)
	}
}

func TestNewDBAuth_DBErrorStillAcceptsLegacyEnvKey(t *testing.T) {
	t.Setenv("API_KEY_SALT", "salt")
	t.Setenv("API_KEY_HASHES", hmacKeyHash("some-key"))

	rec := serveAuth(DBAuthConfig{DB: &scriptedKeyDB{err: errors.New("pool exhausted")}})

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 for a valid legacy key during a DB outage", rec.Code)
	}
}

// Issue #752: a key past expires_at is rejected with a distinct code.
func TestNewDBAuth_ExpiredKeyRejectedWithDistinctCode(t *testing.T) {
	past := time.Now().Add(-time.Minute)
	before := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("expired"))

	rec := serveAuth(DBAuthConfig{DB: &scriptedKeyDB{expiresAt: &past}})

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
	if got := errCode(t, rec); got != "API_KEY_EXPIRED" {
		t.Errorf("error code = %q, want API_KEY_EXPIRED", got)
	}
	if got := testutil.ToFloat64(metrics.AuthKeyLookupFailuresTotal.WithLabelValues("expired")) - before; got != 1 {
		t.Errorf("expired counter delta = %v, want 1", got)
	}
}

func TestNewDBAuth_FutureExpiryAccepted(t *testing.T) {
	future := time.Now().Add(time.Hour)
	if rec := serveAuth(DBAuthConfig{DB: &scriptedKeyDB{expiresAt: &future}}); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
}

// The auth cache must not outlive the key: the entry's TTL is capped at the
// time remaining until expires_at, so the key is re-checked against the DB
// (and rejected) at expiry rather than up to authCacheTTL later.
func TestNewDBAuth_CacheTTLCappedAtExpiry(t *testing.T) {
	srv := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: srv.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })

	soon := time.Now().Add(30 * time.Second)
	if rec := serveAuth(DBAuthConfig{DB: &scriptedKeyDB{expiresAt: &soon}, Redis: rdb}); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	ttl := srv.TTL(authRedisCacheKey(sha256KeyHash("some-key")))
	if ttl <= 0 || ttl > 30*time.Second {
		t.Fatalf("cache TTL = %v, want in (0, 30s]", ttl)
	}
}

func TestGraphQLDBAuth_ExpiredKeyRejected(t *testing.T) {
	past := time.Now().Add(-time.Minute)
	authFn := GraphQLDBAuth(DBAuthConfig{DB: &scriptedKeyDB{expiresAt: &past}})
	if _, _, ok := authFn(context.Background(), "some-key"); ok {
		t.Fatal("expired key authenticated on GraphQL")
	}
}

// Issue #1023: a key with allowed_origins set only authenticates a request
// whose Origin header matches one of those entries.
func TestNewDBAuth_OriginRestriction(t *testing.T) {
	db := &scriptedKeyDB{allowedOrigins: []string{"https://app.example.com", "https://*.example.com"}}

	cases := []struct {
		name   string
		origin string
		want   int
	}{
		{"exact match allowed", "https://app.example.com", http.StatusOK},
		{"wildcard subdomain allowed", "https://api.example.com", http.StatusOK},
		{"bare wildcard domain rejected", "https://example.com", http.StatusForbidden},
		{"non-matching origin rejected", "https://evil.com", http.StatusForbidden},
		{"missing origin rejected", "", http.StatusForbidden},
		{"wrong scheme rejected", "http://app.example.com", http.StatusForbidden},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := serveAuthWithOrigin(DBAuthConfig{DB: db}, tc.origin)
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d", rec.Code, tc.want)
			}
			if tc.want == http.StatusForbidden {
				if got := errCode(t, rec); got != "FORBIDDEN" {
					t.Errorf("error code = %q, want FORBIDDEN", got)
				}
			}
		})
	}
}

// An unrestricted key (no allowed_origins) must keep working with or
// without an Origin header — this is the default, pre-#1023 behavior.
func TestNewDBAuth_UnrestrictedKeyIgnoresOrigin(t *testing.T) {
	db := &scriptedKeyDB{}
	if rec := serveAuthWithOrigin(DBAuthConfig{DB: db}, ""); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 with no Origin", rec.Code)
	}
	if rec := serveAuthWithOrigin(DBAuthConfig{DB: db}, "https://anything.example"); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 with an arbitrary Origin", rec.Code)
	}
}

// The Redis-cache-hit path must enforce the same restriction as the DB
// lookup path, since a restricted key's allowed_origins rides along in the
// cached value too.
func TestNewDBAuth_OriginRestrictionEnforcedFromCache(t *testing.T) {
	srv := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: srv.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })

	db := &scriptedKeyDB{allowedOrigins: []string{"https://app.example.com"}}
	cfg := DBAuthConfig{DB: db, Redis: rdb}

	// First request populates the cache via the DB path.
	if rec := serveAuthWithOrigin(cfg, "https://app.example.com"); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 on first (DB) request", rec.Code)
	}

	// Second request must hit the cache (not scriptedKeyDB, which would
	// panic on the connection_init-less Scan here if re-invoked incorrectly)
	// and still enforce the restriction.
	if rec := serveAuthWithOrigin(cfg, "https://evil.com"); rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 on cached request with wrong origin", rec.Code)
	}
	if rec := serveAuthWithOrigin(cfg, "https://app.example.com"); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 on cached request with matching origin", rec.Code)
	}
}

func TestOriginAllowed(t *testing.T) {
	cases := []struct {
		name     string
		allowed  []string
		origin   string
		wantPass bool
	}{
		{"empty allowlist permits anything", nil, "", true},
		{"empty allowlist permits a set origin", nil, "https://x.com", true},
		{"exact match", []string{"https://a.com"}, "https://a.com", true},
		{"case-sensitive host mismatch", []string{"https://a.com"}, "https://A.com", false},
		{"port mismatch", []string{"https://a.com:8080"}, "https://a.com", false},
		{"scheme mismatch", []string{"https://a.com"}, "http://a.com", false},
		{"wildcard subdomain match", []string{"https://*.a.com"}, "https://sub.a.com", true},
		{"wildcard does not match bare domain", []string{"https://*.a.com"}, "https://a.com", false},
		{"wildcard does not match unrelated suffix", []string{"https://*.a.com"}, "https://evila.com", false},
		{"restricted key rejects missing origin", []string{"https://a.com"}, "", false},
		{"multiple entries, second matches", []string{"https://a.com", "https://b.com"}, "https://b.com", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := originAllowed(tc.allowed, tc.origin); got != tc.wantPass {
				t.Errorf("originAllowed(%v, %q) = %v, want %v", tc.allowed, tc.origin, got, tc.wantPass)
			}
		})
	}
}
