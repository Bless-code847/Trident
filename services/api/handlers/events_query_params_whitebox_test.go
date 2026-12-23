package handlers

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/Depo-dev/trident/services/api/cursor"
	"github.com/Depo-dev/trident/services/api/gen"
	"github.com/Depo-dev/trident/services/api/internal/contracttest"
)

// Every query parameter GET /v1/events accepts must change the gRPC request.
// Issue #950: event_type was validated and then dropped, so callers got
// unfiltered data with a 200.
func TestListEventsForwardsEveryAcceptedParam(t *testing.T) {
	samples := map[string]string{
		"limit":      "7",
		"ledgerFrom": "100",
		"ledgerTo":   "200",
		"contractId": testContractID,
		"cursor":     cursor.Encode("100:1"),
		"event_type": "diagnostic",
		"topic0":     "transfer",
		"topic1":     "mint",
	}

	forward := func(t *testing.T, query url.Values) *gen.ListEventsRequest {
		t.Helper()
		fake := &gqlFakeEventsClient{}
		setEventsClientForTest(t, fake)
		rec := httptest.NewRecorder()
		ListEvents(rec, httptest.NewRequest(http.MethodGet, "/v1/events?"+query.Encode(), nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("want 200, got %d: %s", rec.Code, rec.Body.String())
		}
		return fake.gotList
	}

	baseline := forward(t, nil)
	for _, name := range listEventsQueryParams {
		t.Run(name, func(t *testing.T) {
			value, ok := samples[name]
			if !ok {
				t.Fatalf("no sample value for accepted parameter %q; add one", name)
			}
			if got := forward(t, url.Values{name: {value}}); proto.Equal(got, baseline) {
				t.Errorf("%s=%s is accepted but never reaches the backend", name, value)
			}
		})
	}
}

// The accepted parameters and the documented ones must be the same set.
func TestListEventsParamsMatchOpenAPISpec(t *testing.T) {
	documented := map[string]bool{}
	for _, p := range contracttest.LoadSpec(t).Paths.Value("/v1/events").Get.Parameters {
		if p.Value.In == "query" {
			documented[p.Value.Name] = true
		}
	}
	for _, name := range listEventsQueryParams {
		if !documented[name] {
			t.Errorf("%q is accepted but missing from api/openapi.yaml", name)
		}
		delete(documented, name)
	}
	for name := range documented {
		t.Errorf("%q is in api/openapi.yaml but not accepted", name)
	}
}
