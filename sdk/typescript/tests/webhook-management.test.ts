import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TridentApiError, TridentClient, TridentError } from "../src/index.js";

const BASE_URL = "http://localhost:3000";
const API_KEY = "test-key";

function client(opts: Partial<ConstructorParameters<typeof TridentClient>[0]> = {}) {
  return new TridentClient({
    apiUrl: BASE_URL,
    apiKey: API_KEY,
    network: "testnet",
    ...opts,
  });
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: { get: () => null },
  };
}

function noContentResponse() {
  return {
    ok: true,
    status: 204,
    json: () => Promise.reject(new Error("no body")),
    text: () => Promise.resolve(""),
    headers: { get: () => null },
  };
}

function errorResponse(status: number, code: string, message: string) {
  const body = JSON.stringify({ error: { code, message } });
  return {
    ok: false,
    status,
    json: () => Promise.resolve({}),
    text: () => Promise.resolve(body),
    headers: { get: () => null },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const mockEvent = {
  id: "00000000-0000-0000-0000-000000000001",
  contract_id: "CTEST",
  ledger_sequence: 100,
  ledger_timestamp: "2024-01-01T00:00:00Z",
  transaction_hash: "abc123",
  event_index: 0,
  event_type: "contract",
  topics: ["transfer"],
  data: '"null"',
  created_at: "2024-01-01T00:00:00Z",
};

describe("batchGetEvents", () => {
  it("returns events and missing ids from a single POST", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ events: [mockEvent], missing: ["00000000-0000-0000-0000-000000000002"] }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await client().batchGetEvents([mockEvent.id, "00000000-0000-0000-0000-000000000002"]);

    expect(result.events).toHaveLength(1);
    expect(result.events[0].contractId).toBe("CTEST");
    expect(result.missing).toEqual(["00000000-0000-0000-0000-000000000002"]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/v1/events/batch");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      ids: [mockEvent.id, "00000000-0000-0000-0000-000000000002"],
    });
  });

  it("rejects more than 100 ids without making a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const ids = Array.from({ length: 101 }, (_, i) => `id-${i}`);
    const err = await client()
      .batchGetEvents(ids)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TridentError);
    expect((err as TridentError).code).toBe("INVALID_ARGUMENT");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns empty results for an empty id list without making a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await client().batchGetEvents([]);
    expect(result).toEqual({ events: [], missing: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries a network error even without an idempotency key (side-effect free)", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(jsonResponse({ events: [], missing: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const c = client({ retry: { maxAttempts: 2, baseDelayMs: 10, jitter: false } });
    const resultPromise = c.batchGetEvents([mockEvent.id]);
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result).toEqual({ events: [], missing: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("getIndexerStats", () => {
  it("maps snake_case response to camelCase IndexerStats", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          status: "healthy",
          network: "testnet",
          last_ledger_indexed: 100,
          chain_tip_ledger: 101,
          lag_ledgers: 1,
          lag_seconds_estimated: 5.0,
          events_indexed_total: 1000,
          events_last_poll: 10,
          avg_poll_duration_ms: 50,
          last_poll_at: "2024-01-01T00:00:00Z",
        }),
      ),
    );

    const stats = await client().getIndexerStats();
    expect(stats.status).toBe("healthy");
    expect(stats.lastLedgerIndexed).toBe(100);
    expect(stats.lagSecondsEstimated).toBe(5.0);
  });
});

describe("getContractStats", () => {
  it("forwards query params and maps the response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        contracts: [
          {
            contract_id: "CTEST",
            event_count: 5,
            last_seen_ledger: 100,
            last_seen_at: "2024-01-01T00:00:00Z",
            invocation_count: 3,
            total_fee_charged: null,
            avg_fee_charged: null,
            avg_cpu_instructions: null,
            avg_read_bytes: null,
            avg_write_bytes: null,
          },
        ],
        from_ledger: 0,
        to_ledger: 100,
        network: "testnet",
        generated_at: "2024-01-01T00:00:00Z",
        has_more: false,
        next_cursor: null,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await client().getContractStats({ limit: 10, network: "testnet" });

    expect(result.contracts[0].contractId).toBe("CTEST");
    expect(result.contracts[0].eventCount).toBe(5);
    expect(result.hasMore).toBe(false);

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("limit=10");
    expect(url).toContain("network=testnet");
  });
});

describe("getHealth", () => {
  it("returns the liveness status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ status: "ok" })));
    const health = await client().getHealth();
    expect(health.status).toBe("ok");
  });
});

describe("webhook management", () => {
  it("createWebhook sends an auto-generated Idempotency-Key when none is given", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          id: "wh_1",
          secret: "whsec_abc",
          targetUrl: "https://example.com/hook",
          contractId: "CTEST",
          network: "testnet",
        },
        201,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await client().createWebhook({
      contractId: "CTEST",
      targetUrl: "https://example.com/hook",
    });

    expect(result.secret).toBe("whsec_abc");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/v1/webhooks");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBeTruthy();
    // A valid UUID v4 was generated.
    expect(headers["Idempotency-Key"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("createWebhook uses a caller-supplied Idempotency-Key when given", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        { id: "wh_1", secret: "whsec_abc", targetUrl: "https://example.com/hook", contractId: "CTEST", network: "testnet" },
        201,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await client().createWebhook(
      { contractId: "CTEST", targetUrl: "https://example.com/hook" },
      { idempotencyKey: "my-key-123" },
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("my-key-123");
  });

  it("createWebhook does NOT retry a network error without surviving idempotency (key is always auto-generated, so it DOES retry)", async () => {
    // createWebhook always has an idempotency key (auto-generated when the
    // caller doesn't pass one), so it is always retry-eligible -- this test
    // pins that the auto-generated key is reused across attempts, not
    // regenerated per attempt (which would defeat the point).
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(
        jsonResponse(
          { id: "wh_1", secret: "whsec_abc", targetUrl: "https://example.com/hook", contractId: "CTEST", network: "testnet" },
          201,
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const c = client({ retry: { maxAttempts: 2, baseDelayMs: 10, jitter: false } });
    const resultPromise = c.createWebhook({
      contractId: "CTEST",
      targetUrl: "https://example.com/hook",
    });
    await vi.runAllTimersAsync();
    await resultPromise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const key1 = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    const key2 = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(key1["Idempotency-Key"]).toBe(key2["Idempotency-Key"]);
  });

  it("listWebhooks maps has_more/next_cursor and forwards pagination params", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        webhooks: [
          {
            id: "wh_1",
            contractId: "CTEST",
            network: "testnet",
            targetUrl: "https://example.com/hook",
            createdAt: "2024-01-01T00:00:00Z",
          },
        ],
        has_more: true,
        next_cursor: "cursor-1",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await client().listWebhooks({ limit: 5, cursor: "abc" });
    expect(result.webhooks).toHaveLength(1);
    expect(result.hasMore).toBe(true);
    expect(result.cursor).toBe("cursor-1");

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("limit=5");
    expect(url).toContain("cursor=abc");
  });

  it("listAllWebhooks follows the cursor across pages", async () => {
    const page1 = {
      webhooks: [{ id: "wh_1", contractId: "CTEST", network: "testnet", targetUrl: "https://a", createdAt: "2024-01-01T00:00:00Z" }],
      has_more: true,
      next_cursor: "cursor-1",
    };
    const page2 = {
      webhooks: [{ id: "wh_2", contractId: "CTEST", network: "testnet", targetUrl: "https://b", createdAt: "2024-01-01T00:00:00Z" }],
      has_more: false,
      next_cursor: null,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(page1))
      .mockResolvedValueOnce(jsonResponse(page2));
    vi.stubGlobal("fetch", fetchMock);

    const ids: string[] = [];
    for await (const webhook of client().listAllWebhooks()) {
      ids.push(webhook.id);
    }

    expect(ids).toEqual(["wh_1", "wh_2"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("deleteWebhook handles a 204 No Content response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(noContentResponse()));
    await expect(client().deleteWebhook("wh_1")).resolves.toBeUndefined();
  });

  it("deleteWebhook does not retry a network error", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    vi.stubGlobal("fetch", fetchMock);

    const c = client({ retry: { maxAttempts: 3, baseDelayMs: 10, jitter: false } });
    const resultPromise = c.deleteWebhook("wh_1").catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await resultPromise;

    expect(err).toBeInstanceOf(TridentError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("pauseWebhook and resumeWebhook PATCH the right URL", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ status: "paused" }))
      .mockResolvedValueOnce(jsonResponse({ status: "resumed" }));
    vi.stubGlobal("fetch", fetchMock);

    const c = client();
    const paused = await c.pauseWebhook("wh_1");
    expect(paused.status).toBe("paused");
    const resumed = await c.resumeWebhook("wh_1");
    expect(resumed.status).toBe("resumed");

    const [pauseUrl, pauseInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(pauseUrl).toContain("/v1/webhooks/wh_1/pause");
    expect(pauseInit.method).toBe("PATCH");

    const [resumeUrl] = fetchMock.mock.calls[1] as [string];
    expect(resumeUrl).toContain("/v1/webhooks/wh_1/resume");
  });

  it("rotateWebhookSecret sends an Idempotency-Key and returns both secrets", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ id: "wh_1", secret: "whsec_new", previousSecret: "whsec_old" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await client().rotateWebhookSecret("wh_1");
    expect(result.secret).toBe("whsec_new");
    expect(result.previousSecret).toBe("whsec_old");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/v1/webhooks/wh_1/rotate-secret");
    const headers = init.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBeTruthy();
  });

  it("maps an API error to TridentApiError for a mutating webhook call", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(errorResponse(404, "NOT_FOUND", "webhook not found")),
    );

    const err = await client()
      .deleteWebhook("missing")
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TridentApiError);
    expect((err as TridentApiError).status).toBe(404);
    expect((err as TridentApiError).code).toBe("NOT_FOUND");
  });
});
