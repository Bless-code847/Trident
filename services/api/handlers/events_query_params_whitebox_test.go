package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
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
		"topic2":     "GTO",
		"topic3":     "USDC",
		"txHash":     strings.Repeat("ab", 32),
		"order":      "desc",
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

func TestListEventsTxHashAndOrder(t *testing.T) {
	lower := strings.Repeat("ab", 32)
	for _, tc := range []struct {
		name      string
		query     url.Values
		wantCode  int
		wantTx    string
		wantOrder gen.EventOrder
	}{
		{"defaults to ascending", nil, 200, "", gen.EventOrder_EVENT_ORDER_ASC},
		{"valid hash", url.Values{"txHash": {lower}}, 200, lower, gen.EventOrder_EVENT_ORDER_ASC},
		{"uppercase hash", url.Values{"txHash": {strings.ToUpper(lower)}}, 200, lower, gen.EventOrder_EVENT_ORDER_ASC},
		{"hash with contractId", url.Values{"txHash": {lower}, "contractId": {testContractID}}, 200, lower, gen.EventOrder_EVENT_ORDER_ASC},
		{"short hash", url.Values{"txHash": {lower[1:]}}, 400, "", 0},
		{"non-hex hash", url.Values{"txHash": {"zz" + lower[2:]}}, 400, "", 0},
		{"desc", url.Values{"order": {"DESC"}}, 200, "", gen.EventOrder_EVENT_ORDER_DESC},
		{"unknown order", url.Values{"order": {"newest"}}, 400, "", 0},
		{"unknown topic position", url.Values{"topic4": {"x"}}, 400, "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &gqlFakeEventsClient{}
			setEventsClientForTest(t, fake)
			rec := httptest.NewRecorder()
			ListEvents(rec, httptest.NewRequest(http.MethodGet, "/v1/events?"+tc.query.Encode(), nil))
			if rec.Code != tc.wantCode {
				t.Fatalf("want %d, got %d: %s", tc.wantCode, rec.Code, rec.Body.String())
			}
			if tc.wantCode != http.StatusOK {
				if fake.gotList != nil {
					t.Error("an invalid request reached the backend")
				}
				return
			}
			got := fake.gotList
			if got.TransactionHash != tc.wantTx || got.Order != tc.wantOrder || got.ContractId != tc.query.Get("contractId") {
				t.Errorf("forwarded %+v", got)
			}
		})
	}
}

// The backend explains why it rejected a cursor; that reason must reach the
// caller, while a message from any other failure must not.
func TestListEventsPassesOnInvalidArgumentReason(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code int
		want string
	}{
		{status.Error(codes.InvalidArgument, "cursor was issued for a different order"), 400, "different order"},
		{status.Error(codes.Internal, "secret detail"), 500, "failed to fetch events"},
	} {
		setEventsClientForTest(t, &gqlFakeEventsClient{
			listEvents: func(context.Context, *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
				return nil, tc.err
			},
		})
		rec := httptest.NewRecorder()
		ListEvents(rec, httptest.NewRequest(http.MethodGet, "/v1/events", nil))
		if rec.Code != tc.code || !strings.Contains(rec.Body.String(), tc.want) || strings.Contains(rec.Body.String(), "secret") {
			t.Errorf("%v: got %d %s", tc.err, rec.Code, rec.Body.String())
		}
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
