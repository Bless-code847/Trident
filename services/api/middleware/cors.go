package middleware

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"

	"github.com/Depo-dev/trident/services/api/internal/httputil"
)

const (
	corsAllowMethods = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
	corsAllowHeaders = "Authorization, Content-Type, X-Request-ID"
	corsMaxAge       = "86400"
	// corsExposeHeaders lists the non-safelisted response headers browser
	// clients must be able to read: the rate-limit headers and Retry-After
	// documented in api/openapi.yaml for backing off on 429/503, and the
	// request id for correlating a failure with server logs (issue #951).
	corsExposeHeaders = "Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-Request-ID"
)

func CORS(allowedOrigins []string) func(http.Handler) http.Handler {
	wildcard := len(allowedOrigins) == 0

	allowed := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		allowed[o] = struct{}{}
	}

	isAllowed := func(origin string) bool {
		if wildcard {
			return true
		}
		_, ok := allowed[origin]
		return ok
	}

	setCORSHeaders := func(w http.ResponseWriter, origin string) {
		w.Header().Add("Vary", "Origin")
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Methods", corsAllowMethods)
		w.Header().Set("Access-Control-Allow-Headers", corsAllowHeaders)
		w.Header().Set("Access-Control-Max-Age", corsMaxAge)
		// Set before calling next so it is also present on error responses
		// written by inner middleware (rate limit, auth, timeout).
		w.Header().Set("Access-Control-Expose-Headers", corsExposeHeaders)
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origin := r.Header.Get("Origin")
			if origin == "" {
				next.ServeHTTP(w, r)
				return
			}

			if !isAllowed(origin) {
				// Shared error envelope with a documented code and the
				// request id set by the outer RequestID middleware (#952).
				httputil.WriteErrorCtx(r.Context(), w, http.StatusForbidden, httputil.FORBIDDEN, "origin not allowed")
				return
			}

			setCORSHeaders(w, origin)

			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}

// NewCORSFromEnv constructs a CORS middleware from the pre-validated allowed
// origins list. Call ValidateAllowedOrigins at startup before using this.
func NewCORSFromEnv(allowedOrigins []string) func(http.Handler) http.Handler {
	return CORS(allowedOrigins)
}

// NewCORSFromEnvLegacy is the old env-var-only constructor kept for backward
// compatibility during migration. Prefer ValidateAllowedOrigins + NewCORSFromEnv.
func NewCORSFromEnvLegacy() func(http.Handler) http.Handler {
	raw := os.Getenv("ALLOWED_ORIGINS")
	if raw == "" || raw == "*" {
		return CORS(nil)
	}

	parts := strings.Split(raw, ",")
	origins := make([]string, 0, len(parts))
	for _, p := range parts {
		if t := strings.TrimSpace(p); t != "" {
			origins = append(origins, t)
		}
	}
	return CORS(origins)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
