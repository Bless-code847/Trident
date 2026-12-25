package handlers

import "testing"

// Issue #1023: validateAllowedOrigins is the request-side guard that keeps a
// malformed entry out of the database, before middleware.originMatchesPattern
// ever has to parse it at request time.
func TestValidateAllowedOrigins(t *testing.T) {
	cases := []struct {
		name    string
		origins []string
		wantErr bool
	}{
		{"nil is fine (unrestricted)", nil, false},
		{"empty slice is fine (unrestricted)", []string{}, false},
		{"single valid origin", []string{"https://app.example.com"}, false},
		{"valid origin with port", []string{"https://app.example.com:8443"}, false},
		{"valid wildcard subdomain", []string{"https://*.example.com"}, false},
		{"multiple valid entries", []string{"https://a.com", "https://*.b.com"}, false},
		{"missing scheme separator", []string{"app.example.com"}, true},
		{"empty scheme", []string{"://app.example.com"}, true},
		{"empty host", []string{"https://"}, true},
		{"has a path", []string{"https://app.example.com/foo"}, true},
		{"has a query string", []string{"https://app.example.com?x=1"}, true},
		{"bare wildcard host", []string{"https://*."}, true},
		{"wildcard not at a subdomain boundary", []string{"https://ap*p.example.com"}, true},
		{"wildcard in the middle", []string{"https://*.a.*.com"}, true},
		{"too many entries", make([]string, apiKeyAllowedOriginsMaxEntries+1), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "too many entries" {
				for i := range tc.origins {
					tc.origins[i] = "https://a.com"
				}
			}
			verr := validateAllowedOrigins(tc.origins)
			if (verr != nil) != tc.wantErr {
				t.Errorf("validateAllowedOrigins(%v) err = %v, wantErr %v", tc.origins, verr, tc.wantErr)
			}
		})
	}
}
