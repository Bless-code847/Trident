import { z } from "zod";
import { parseApiError, TridentApiError, TridentError } from "./errors.js";
import { redactKey, resolveApiKey, resolveApiUrl } from "./config.js";
import { createSubscription } from "./subscription.js";
import { iterEvents as iterEventsImpl } from "./iterator.js";
import type { IterEventsOptions } from "./iterator.js";
import {
  computeBackoffMs,
  isRetryableStatus,
  parseRetryAfterMs,
  resolveRetryConfig,
  sleep,
} from "./retry.js";
import type { RetryConfig } from "./retry.js";

export { TridentError, TridentApiError } from "./errors.js";
export type { TridentErrorCode } from "./errors.js";
export { ENV_API_KEY, ENV_BASE_URL, redactKey } from "./config.js";
export { iterEvents, DEFAULT_MAX_PAGES } from "./iterator.js";
export type { IterEventsOptions, QueryEventsFn } from "./iterator.js";
export type { components, operations, paths } from "./api-types.gen.js";
export { DEFAULT_RETRY_CONFIG } from "./retry.js";
export type { RetryConfig } from "./retry.js";
export {
  computeSignature,
  DEFAULT_TOLERANCE_SECONDS,
  verifySignature,
  WebhookVerificationError,
} from "./webhook.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export type Network = "mainnet" | "testnet" | "futurenet";
export type TransportType = "rest" | "graphql";

/**
 * Default per-attempt REST timeout. Without one, a stalled server holds the
 * caller open indefinitely: `fetch` has no built-in timeout, and the retry
 * layer only reacts to a settled rejection, so a hung socket is never retried.
 */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Resolves the effective per-attempt timeout: an explicit per-call value wins,
 * then the client-level value, then {@link DEFAULT_TIMEOUT_MS}. `false` at
 * either level disables the timeout. Non-finite or non-positive values are
 * rejected rather than silently producing an immediate abort.
 */
function resolveTimeoutMs(
  override: number | false | undefined,
  clientValue: number | false | undefined,
): number | false {
  const chosen = override ?? clientValue ?? DEFAULT_TIMEOUT_MS;
  if (chosen === false) return false;
  if (!Number.isFinite(chosen) || chosen <= 0) {
    throw new TridentError("INTERNAL", `timeoutMs must be a positive number or false, got ${chosen}`);
  }
  return chosen;
}

export interface TridentClientConfig {
  /** Falls back to the TRIDENT_BASE_URL environment variable when omitted. */
  apiUrl?: string;
  /** Falls back to the TRIDENT_API_KEY environment variable when omitted. */
  apiKey?: string;
  network: Network;
  webSocketImpl?: any;
  transport?: TransportType;
  /**
   * Retry policy applied to idempotent (GET) REST requests. Honours
   * `Retry-After` on 429/503 responses, falling back to exponential backoff
   * with jitter otherwise. Pass `false` to disable retries for this client.
   * Defaults to {@link DEFAULT_RETRY_CONFIG}.
   */
  retry?: RetryConfig | false;
  /**
   * Per-attempt timeout in milliseconds for REST requests. Each retry attempt
   * gets a fresh budget, so this bounds how long any single request can hang
   * rather than the retry sequence as a whole. Pass `false` to wait
   * indefinitely. Defaults to {@link DEFAULT_TIMEOUT_MS}.
   */
  timeoutMs?: number | false;
}

/** Per-call options accepted by every {@link TridentClient} request method. */
export interface RequestOptions {
  /** Overrides the client-level `retry` config for this call only. */
  retry?: RetryConfig | false;
  /** Overrides the client-level `timeoutMs` for this call only. */
  timeoutMs?: number | false;
  /**
   * Idempotency key for a non-GET request that supports one — currently
   * {@link TridentClient.createWebhook} and
   * {@link TridentClient.rotateWebhookSecret}. A POST whose outcome
   * (webhook created, secret rotated) cannot be told apart from "never
   * reached the server" by a network error alone is not safe to retry
   * blindly: retrying could double-fire the side effect. Setting this lets
   * the retry layer repeat the call safely; when omitted on a call that
   * supports one, a fresh UUID is generated automatically so retries are
   * always safe by default. Ignored by methods that don't accept it.
   */
  idempotencyKey?: string;
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export const EventTypeSchema = z.enum(["contract", "system", "diagnostic"]);
export type EventType = z.infer<typeof EventTypeSchema>;

export const SorobanEventSchema = z.object({
  id: z.string(),
  contractId: z.string(),
  ledgerSequence: z.number().int().nonnegative(),
  ledgerTimestamp: z.string(),
  transactionHash: z.string(),
  eventIndex: z.number().int().nonnegative(),
  eventType: EventTypeSchema,
  topics: z.array(z.string()),
  data: z.unknown(),
  createdAt: z.string(),
});
export type SorobanEvent = z.infer<typeof SorobanEventSchema>;

// ---------------------------------------------------------------------------
// Query parameter types
// ---------------------------------------------------------------------------

export interface QueryEventsParams {
  contractId?: string;
  topic0?: string;
  topic1?: string;
  topic2?: string;
  topic3?: string;
  /** Transaction hash (64 hex characters). */
  txHash?: string;
  ledgerFrom?: number;
  ledgerTo?: number;
  after?: string;
  limit?: number;
  eventType?: "contract" | "system" | "diagnostic";
  /**
   * `"asc"` (oldest first, the default) or `"desc"` (newest first). A cursor is
   * only valid with the order that produced it.
   */
  order?: "asc" | "desc";
}

export interface GetEventByIdParams {
  id: string;
}

export interface SubscribeToContractParams {
  contractId: string;
  topic0?: string;
  onEvent: (event: SorobanEvent) => void;
  onError?: (error: Error) => void;
}

export interface Subscription {
  unsubscribe: () => void;
}

export interface PaginatedEvents {
  events: SorobanEvent[];
  cursor: string | null;
  hasMore: boolean;
}

export interface BatchGetEventsResult {
  /** Found events, in request order (deduplicated). */
  events: SorobanEvent[];
  /** Ids that are valid UUIDs but not indexed, in request order. */
  missing: string[];
}

export const LivenessResponseSchema = z.object({ status: z.literal("ok") });
export type LivenessResponse = z.infer<typeof LivenessResponseSchema>;

export const IndexerStatsSchema = z.object({
  status: z.enum(["healthy", "lagging", "stalled"]),
  network: z.string(),
  lastLedgerIndexed: z.number().int().nullable(),
  chainTipLedger: z.number().int().nullable(),
  lagLedgers: z.number().int().nullable(),
  lagSecondsEstimated: z.number().nullable(),
  eventsIndexedTotal: z.number().int().nullable(),
  eventsLastPoll: z.number().int().nullable(),
  avgPollDurationMs: z.number().int().nullable(),
  lastPollAt: z.string().nullable(),
});
export type IndexerStats = z.infer<typeof IndexerStatsSchema>;

const ApiIndexerStatsSchema = z.object({
  status: z.enum(["healthy", "lagging", "stalled"]),
  network: z.string(),
  last_ledger_indexed: z.number().int().nullable(),
  chain_tip_ledger: z.number().int().nullable(),
  lag_ledgers: z.number().int().nullable(),
  lag_seconds_estimated: z.number().nullable(),
  events_indexed_total: z.number().int().nullable(),
  events_last_poll: z.number().int().nullable(),
  avg_poll_duration_ms: z.number().int().nullable(),
  last_poll_at: z.string().nullable(),
});

function apiIndexerStatsToIndexerStats(
  s: z.infer<typeof ApiIndexerStatsSchema>,
): IndexerStats {
  return {
    status: s.status,
    network: s.network,
    lastLedgerIndexed: s.last_ledger_indexed,
    chainTipLedger: s.chain_tip_ledger,
    lagLedgers: s.lag_ledgers,
    lagSecondsEstimated: s.lag_seconds_estimated,
    eventsIndexedTotal: s.events_indexed_total,
    eventsLastPoll: s.events_last_poll,
    avgPollDurationMs: s.avg_poll_duration_ms,
    lastPollAt: s.last_poll_at,
  };
}

export interface GetContractStatsParams {
  fromLedger?: number;
  toLedger?: number;
  network?: "testnet" | "mainnet";
  limit?: number;
  cursor?: string;
}

export const ContractStatsSchema = z.object({
  contractId: z.string(),
  eventCount: z.number().int(),
  lastSeenLedger: z.number().int(),
  lastSeenAt: z.string(),
  invocationCount: z.number().int().nullable(),
  totalFeeCharged: z.number().int().nullable(),
  avgFeeCharged: z.number().nullable(),
  avgCpuInstructions: z.number().nullable(),
  avgReadBytes: z.number().nullable(),
  avgWriteBytes: z.number().nullable(),
});
export type ContractStats = z.infer<typeof ContractStatsSchema>;

export interface PaginatedContractStats {
  contracts: ContractStats[];
  fromLedger: number;
  toLedger: number;
  network: "testnet" | "mainnet";
  generatedAt: string;
  cursor: string | null;
  hasMore: boolean;
}

const ApiContractStatsSchema = z.object({
  contract_id: z.string(),
  event_count: z.number().int(),
  last_seen_ledger: z.number().int(),
  last_seen_at: z.string(),
  invocation_count: z.number().int().nullable(),
  total_fee_charged: z.number().int().nullable(),
  avg_fee_charged: z.number().nullable(),
  avg_cpu_instructions: z.number().nullable(),
  avg_read_bytes: z.number().nullable(),
  avg_write_bytes: z.number().nullable(),
});

const ApiContractStatsResponseSchema = z.object({
  contracts: z.array(ApiContractStatsSchema),
  from_ledger: z.number().int(),
  to_ledger: z.number().int(),
  network: z.enum(["testnet", "mainnet"]),
  generated_at: z.string(),
  has_more: z.boolean(),
  next_cursor: z.string().nullable().optional(),
});

function apiContractStatsToContractStats(
  c: z.infer<typeof ApiContractStatsSchema>,
): ContractStats {
  return {
    contractId: c.contract_id,
    eventCount: c.event_count,
    lastSeenLedger: c.last_seen_ledger,
    lastSeenAt: c.last_seen_at,
    invocationCount: c.invocation_count,
    totalFeeCharged: c.total_fee_charged,
    avgFeeCharged: c.avg_fee_charged,
    avgCpuInstructions: c.avg_cpu_instructions,
    avgReadBytes: c.avg_read_bytes,
    avgWriteBytes: c.avg_write_bytes,
  };
}

// ---------------------------------------------------------------------------
// Webhook management types (issue #1016 — parity with the Go and Rust SDKs,
// which gained these in issue #677)
// ---------------------------------------------------------------------------

export interface CreateWebhookParams {
  contractId: string;
  targetUrl: string;
  topic0?: string;
  network?: string;
}

export const WebhookSubscriptionSchema = z.object({
  id: z.string(),
  contractId: z.string(),
  network: z.string(),
  targetUrl: z.string(),
  topic0: z.string().nullable().optional(),
  apiKeyId: z.string().nullable().optional(),
  createdAt: z.string(),
  pausedAt: z.string().nullable().optional(),
});
export type WebhookSubscription = z.infer<typeof WebhookSubscriptionSchema>;

export const CreateWebhookResponseSchema = z.object({
  id: z.string(),
  secret: z.string(),
  targetUrl: z.string(),
  contractId: z.string(),
  network: z.string(),
});
export type CreateWebhookResponse = z.infer<typeof CreateWebhookResponseSchema>;

export const ListWebhooksResponseSchema = z.object({
  webhooks: z.array(WebhookSubscriptionSchema),
  hasMore: z.boolean(),
  cursor: z.string().nullable(),
});
export type ListWebhooksResponse = z.infer<typeof ListWebhooksResponseSchema>;

const ApiListWebhooksResponseSchema = z.object({
  webhooks: z.array(WebhookSubscriptionSchema),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

export interface ListWebhooksParams {
  limit?: number;
  cursor?: string;
}

export const WebhookStatusResponseSchema = z.object({
  status: z.enum(["paused", "resumed"]),
});
export type WebhookStatusResponse = z.infer<typeof WebhookStatusResponseSchema>;

export const RotateWebhookSecretResponseSchema = z.object({
  id: z.string(),
  secret: z.string(),
  previousSecret: z.string(),
});
export type RotateWebhookSecretResponse = z.infer<
  typeof RotateWebhookSecretResponseSchema
>;

const VoidResponseSchema = z.void();

// ---------------------------------------------------------------------------
// Internal API response schemas (snake_case, as returned by the Go API)
// ---------------------------------------------------------------------------

const ApiEventSchema = z.object({
  id: z.string(),
  contract_id: z.string(),
  ledger_sequence: z.number().int().nonnegative(),
  ledger_timestamp: z.string(),
  transaction_hash: z.string(),
  event_index: z.number().int().nonnegative(),
  event_type: z.string(),
  topics: z.array(z.string()),
  data: z.string(),
  created_at: z.string(),
});

const ApiListEventsResponseSchema = z.object({
  events: z.array(ApiEventSchema),
  next_cursor: z.string().nullable(),
  has_more: z.boolean(),
});

function apiEventToSorobanEvent(
  e: z.infer<typeof ApiEventSchema>,
): SorobanEvent {
  return SorobanEventSchema.parse({
    id: e.id,
    contractId: e.contract_id,
    ledgerSequence: e.ledger_sequence,
    ledgerTimestamp: e.ledger_timestamp,
    transactionHash: e.transaction_hash,
    eventIndex: e.event_index,
    eventType: e.event_type,
    topics: e.topics,
    data: (() => {
      try {
        return JSON.parse(e.data);
      } catch {
        return e.data;
      }
    })(),
    createdAt: e.created_at,
  });
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class TridentClient {
  private readonly config: TridentClientConfig;
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly transport: "rest" | "graphql";
  private graphqlTransport?: any; // Lazy-loaded GraphQL transport

  constructor(config: TridentClientConfig) {
    this.config = config;
    this.apiUrl = resolveApiUrl(config.apiUrl);
    this.apiKey = resolveApiKey(config.apiKey);
    this.transport = config.transport ?? "rest";
  }

  /** Redacted string representation — never includes the raw API key. */
  toString(): string {
    return `TridentClient(apiUrl=${this.apiUrl}, apiKey=${redactKey(this.apiKey)})`;
  }

  /** Ensures Node's `console.log`/`util.inspect` also redact the API key. */
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  private get headers(): Record<string, string> {
    return {
      "X-API-Key": this.apiKey,
      "Content-Type": "application/json",
    };
  }

  /** GET-only convenience wrapper over {@link request}. */
  private async fetchJSON<T>(
    url: string,
    schema: z.ZodType<T>,
    retryOverride?: RetryConfig | false,
    timeoutOverride?: number | false,
  ): Promise<T> {
    return this.request("GET", url, schema, {
      retry: retryOverride,
      timeoutMs: timeoutOverride,
    });
  }

  /**
   * Issues one HTTP request, retrying according to the effective retry
   * policy, and parses the response body against `schema`.
   *
   * Retry eligibility (issue #1016): `GET` is always eligible, same as
   * before. A non-GET request is eligible only when `opts.sideEffectFree`
   * is set (true for `batchGetEvents` — a POST with no side effects, same
   * reasoning the Go SDK's `do` uses for treating it as always-safe to
   * retry) or when `opts.idempotencyKey` is set and sent as the
   * `Idempotency-Key` header. Without either, a network error on a mutating
   * request throws immediately rather than retrying: the request may have
   * already reached the server, and retrying blind could double-fire the
   * side effect (create two webhooks, rotate a secret twice).
   */
  private async request<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    schema: z.ZodType<T>,
    opts: {
      body?: unknown;
      idempotencyKey?: string;
      retry?: RetryConfig | false;
      timeoutMs?: number | false;
      sideEffectFree?: boolean;
    } = {},
  ): Promise<T> {
    const retryEligible =
      method === "GET" || opts.sideEffectFree === true || opts.idempotencyKey !== undefined;
    const retryCfg = resolveRetryConfig(
      retryEligible ? opts.retry : false,
      retryEligible ? this.config.retry : false,
    );
    const maxAttempts = retryCfg ? retryCfg.maxAttempts : 1;
    const timeoutMs = resolveTimeoutMs(opts.timeoutMs, this.config.timeoutMs);
    let totalWaitedMs = 0;
    const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;

    for (let attempt = 1; ; attempt++) {
      let res: Response;
      // A fresh controller per attempt: an aborted signal stays aborted, so
      // reusing one would make every retry fail instantly.
      const controller = timeoutMs === false ? undefined : new AbortController();
      const timer =
        controller === undefined
          ? undefined
          : setTimeout(() => controller.abort(), timeoutMs as number);
      const headers: Record<string, string> = { ...this.headers };
      if (opts.idempotencyKey !== undefined) {
        headers["Idempotency-Key"] = opts.idempotencyKey;
      }
      try {
        res = await fetch(url, {
          method,
          headers,
          body: bodyText,
          signal: controller?.signal,
        });
      } catch (cause) {
        const timedOut = controller?.signal.aborted === true;
        if (retryCfg && attempt < maxAttempts) {
          const waitMs = computeBackoffMs(attempt, retryCfg);
          if (totalWaitedMs + waitMs <= retryCfg.maxTotalWaitMs) {
            totalWaitedMs += waitMs;
            await sleep(waitMs);
            continue;
          }
        }
        const err = timedOut
          ? new TridentError(
              "TIMEOUT",
              `Request timed out after ${timeoutMs}ms${attempt > 1 ? ` on each of ${attempt} attempts` : ""}`,
              cause,
            )
          : new TridentError(
              attempt > 1 ? "RETRY_EXHAUSTED" : "INTERNAL",
              attempt > 1
                ? `Network request failed after ${attempt} attempts`
                : "Network request failed",
              cause,
            );
        err.attempts = attempt;
        throw err;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      if (!res.ok) {
        if (retryCfg && isRetryableStatus(res.status) && attempt < maxAttempts) {
          const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after"));
          const waitMs = retryAfterMs ?? computeBackoffMs(attempt, retryCfg);
          if (totalWaitedMs + waitMs <= retryCfg.maxTotalWaitMs) {
            totalWaitedMs += waitMs;
            await sleep(waitMs);
            continue;
          }
        }
        const body = await res.text().catch(() => "");
        const apiError = parseApiError(res.status, body);
        apiError.attempts = attempt;
        throw apiError;
      }

      if (res.status === 204) {
        return schema.parse(undefined);
      }

      const json: unknown = await res.json().catch((cause: unknown) => {
        throw new TridentError("INTERNAL", "Failed to parse response JSON", cause);
      });

      return schema.parse(json);
    }
  }

  private async getGraphQLTransport() {
    if (this.graphqlTransport) {
      return this.graphqlTransport;
    }
    // Lazy load GraphQL transport only when needed
    const { GraphQLTransport } = await import("./transports/graphql.js");
    this.graphqlTransport = new GraphQLTransport(this.apiUrl, this.apiKey);
    return this.graphqlTransport;
  }

  /**
   * Query historical Soroban events with optional filtering.
   *
   * Results are cursor-paginated — pass the returned `cursor` as `after` on
   * the next call to fetch the next page.
   */
  async queryEvents(
    params: QueryEventsParams,
    options?: RequestOptions,
  ): Promise<PaginatedEvents> {
    if (this.transport === "graphql") {
      const transport = await this.getGraphQLTransport();
      return transport.queryEvents(
        params.contractId,
        params.topic0,
        params.topic1,
        params.ledgerFrom,
        params.ledgerTo,
        params.limit,
        params.after,
        params.eventType,
        params.topic2,
        params.topic3,
        params.txHash,
        params.order,
      );
    }

    // REST transport (default)
    const qs = new URLSearchParams();
    if (params.contractId) qs.set("contractId", params.contractId);
    if (params.topic0) qs.set("topic0", params.topic0);
    if (params.topic1) qs.set("topic1", params.topic1);
    if (params.topic2) qs.set("topic2", params.topic2);
    if (params.topic3) qs.set("topic3", params.topic3);
    if (params.txHash) qs.set("txHash", params.txHash);
    if (params.order) qs.set("order", params.order);
    if (params.ledgerFrom !== undefined)
      qs.set("ledgerFrom", String(params.ledgerFrom));
    if (params.ledgerTo !== undefined)
      qs.set("ledgerTo", String(params.ledgerTo));
    if (params.after) qs.set("cursor", params.after);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.eventType) qs.set("event_type", params.eventType);

    const url = `${this.config.apiUrl}/v1/events?${qs.toString()}`;
    const resp = await this.fetchJSON(
      url,
      ApiListEventsResponseSchema,
      options?.retry,
      options?.timeoutMs,
    );

    return {
      events: resp.events.map(apiEventToSorobanEvent),
      cursor: resp.next_cursor,
      hasMore: resp.has_more,
    };
  }

  /**
   * Auto-paginating async iterator over {@link queryEvents}.
   *
   * Yields every matching event across every page, following the server's
   * cursor automatically until there are no more results — so callers can just
   * write `for await (const event of client.iterEvents(params))` instead of
   * hand-rolling a `hasMore`/`cursor` loop.
   *
   * Stops when the server reports `has_more === false`. Fetches at most
   * `options.maxPages` pages (default 100); if that limit is reached while more
   * results remain, throws `TridentError` with code `ITERATION_LIMIT`. Any
   * `TridentError` from an underlying page request propagates transparently.
   */
  iterEvents(
    params: QueryEventsParams,
    options?: IterEventsOptions,
  ): AsyncIterable<SorobanEvent> {
    return iterEventsImpl(
      (p: QueryEventsParams) => this.queryEvents(p),
      params,
      options,
    );
  }

  /**
   * Fetch a single event by its UUID.
   *
   * Throws `TridentError` with code `NOT_FOUND` if no event exists.
   */
  async getEventById(
    params: GetEventByIdParams,
    options?: RequestOptions,
  ): Promise<SorobanEvent> {
    if (this.transport === "graphql") {
      const transport = await this.getGraphQLTransport();
      return transport.getEventById(params.id);
    }

    // REST transport (default)
    const url = `${this.config.apiUrl}/v1/events/${encodeURIComponent(params.id)}`;
    const apiEvent = await this.fetchJSON(url, ApiEventSchema, options?.retry, options?.timeoutMs);
    return apiEventToSorobanEvent(apiEvent);
  }

  /**
   * Open a real-time WebSocket subscription to events emitted by a contract.
   *
   * For GraphQL transport, requires graphql-ws to be installed.
   * For REST transport, uses native WebSocket.
   */
  subscribeToContract(params: SubscribeToContractParams): Subscription {
    if (params.topic0 !== undefined && params.topic0 === "") {
      throw new TridentApiError(
        400,
        "INVALID_ARGUMENT",
        "topic0 must not be an empty string; omit the field to receive all events",
      );
    }

    if (this.transport === "graphql") {
      // GraphQL subscriptions require graphql-ws
      try {
        // Attempt to import graphql-ws
        require("graphql-ws");
      } catch {
        throw new TridentError(
          "INTERNAL",
          "GraphQL subscriptions require graphql-ws. Install it with: npm install graphql-ws",
        );
      }

      // Use graphql-ws protocol for subscriptions
      // This will be implemented via the graphql-ws client library
      throw new TridentError(
        "INTERNAL",
        "GraphQL subscriptions are not yet fully implemented",
      );
    }

    // REST transport (default) - use native WebSocket
    const wsBase = this.apiUrl
      .replace(/^https:\/\//, "wss://")
      .replace(/^http:\/\//, "ws://");

    const qs = new URLSearchParams({ contractId: params.contractId });
    if (params.topic0) qs.set("topic0", params.topic0);

    const wsUrl = `${wsBase}/ws?${qs.toString()}`;
    return createSubscription(wsUrl, params, this.config.webSocketImpl);
  }

  // -------------------------------------------------------------------
  // Batch, stats, health (issue #1016 — parity with Go/Rust)
  // -------------------------------------------------------------------

  /**
   * Fetch multiple events by id in a single request.
   *
   * The 100-id limit is also enforced client-side (before any request is
   * sent) with a clear error, matching the Go SDK, rather than letting
   * every over-limit call round-trip to the server just to learn the same
   * thing from a 400.
   */
  async batchGetEvents(
    ids: string[],
    options?: RequestOptions,
  ): Promise<BatchGetEventsResult> {
    if (ids.length === 0) {
      return { events: [], missing: [] };
    }
    if (ids.length > 100) {
      throw new TridentError(
        "INVALID_ARGUMENT",
        `batchGetEvents supports at most 100 ids, got ${ids.length}`,
      );
    }

    const url = `${this.apiUrl}/v1/events/batch`;
    const schema = z.object({
      events: z.array(ApiEventSchema),
      missing: z.array(z.string()),
    });
    const resp = await this.request("POST", url, schema, {
      body: { ids },
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
      // No side effects: a retried batch-get cannot double-fire anything,
      // same reasoning as the Go SDK's `do` for this endpoint.
      sideEffectFree: true,
    });
    return {
      events: resp.events.map(apiEventToSorobanEvent),
      missing: resp.missing,
    };
  }

  /** Real-time indexer health, throughput, and data-freshness metrics. */
  async getIndexerStats(options?: RequestOptions): Promise<IndexerStats> {
    const url = `${this.apiUrl}/v1/stats/indexer`;
    const resp = await this.request("GET", url, ApiIndexerStatsSchema, {
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
    return apiIndexerStatsToIndexerStats(resp);
  }

  /** Contracts sorted by event count, with optional ledger-range filtering. */
  async getContractStats(
    params: GetContractStatsParams = {},
    options?: RequestOptions,
  ): Promise<PaginatedContractStats> {
    const qs = new URLSearchParams();
    if (params.fromLedger !== undefined) qs.set("from_ledger", String(params.fromLedger));
    if (params.toLedger !== undefined) qs.set("to_ledger", String(params.toLedger));
    if (params.network) qs.set("network", params.network);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);

    const url = `${this.apiUrl}/v1/stats/contracts?${qs.toString()}`;
    const resp = await this.request("GET", url, ApiContractStatsResponseSchema, {
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
    return {
      contracts: resp.contracts.map(apiContractStatsToContractStats),
      fromLedger: resp.from_ledger,
      toLedger: resp.to_ledger,
      network: resp.network,
      generatedAt: resp.generated_at,
      cursor: resp.next_cursor ?? null,
      hasMore: resp.has_more,
    };
  }

  /** Cheap liveness check — no dependency calls. Always `{ status: "ok" }` while the process is up. */
  async getHealth(options?: RequestOptions): Promise<LivenessResponse> {
    const url = `${this.apiUrl}/v1/health`;
    return this.request("GET", url, LivenessResponseSchema, {
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
  }

  // -------------------------------------------------------------------
  // Webhook subscription management (issue #1016 — parity with Go/Rust,
  // which gained these methods in issue #677).
  //
  // Signature verification for INCOMING deliveries is `verifySignature` in
  // webhook.ts, deliberately separate from these — these manage the
  // subscription resource itself via the /v1/webhooks API.
  // -------------------------------------------------------------------

  /**
   * Create a webhook subscription for a contract's events.
   *
   * The returned `secret` is shown only once — store it to verify incoming
   * deliveries with {@link verifySignature}.
   */
  async createWebhook(
    params: CreateWebhookParams,
    options?: RequestOptions,
  ): Promise<CreateWebhookResponse> {
    const url = `${this.apiUrl}/v1/webhooks`;
    const idempotencyKey = options?.idempotencyKey ?? crypto.randomUUID();
    return this.request("POST", url, CreateWebhookResponseSchema, {
      body: {
        contractId: params.contractId,
        targetUrl: params.targetUrl,
        topic0: params.topic0,
        network: params.network,
      },
      idempotencyKey,
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * List webhook subscriptions for the caller's API key, cursor-paginated.
   */
  async listWebhooks(
    params: ListWebhooksParams = {},
    options?: RequestOptions,
  ): Promise<ListWebhooksResponse> {
    const qs = new URLSearchParams();
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.cursor) qs.set("cursor", params.cursor);

    const url = `${this.apiUrl}/v1/webhooks?${qs.toString()}`;
    const resp = await this.request("GET", url, ApiListWebhooksResponseSchema, {
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
    return {
      webhooks: resp.webhooks,
      hasMore: resp.has_more,
      cursor: resp.next_cursor,
    };
  }

  /**
   * Async iterator over every webhook subscription for the caller's API
   * key, following the server's cursor automatically across pages.
   */
  async *listAllWebhooks(
    params: Omit<ListWebhooksParams, "cursor"> = {},
    options?: RequestOptions,
  ): AsyncIterable<WebhookSubscription> {
    let cursor: string | null = null;
    for (;;) {
      const page = await this.listWebhooks(
        { ...params, cursor: cursor ?? undefined },
        options,
      );
      for (const webhook of page.webhooks) {
        yield webhook;
      }
      if (!page.hasMore || !page.cursor) {
        return;
      }
      cursor = page.cursor;
    }
  }

  /**
   * Permanently delete a webhook subscription.
   *
   * Not retried on a network error: a delete is not safe to repeat blindly
   * (a successful delete followed by a lost response would make the retry
   * fail with `NOT_FOUND` instead of confirming the original request
   * succeeded). Fine print matches the REST API: a subscription owned by a
   * different API key returns the same "not found" error as one that
   * doesn't exist at all.
   */
  async deleteWebhook(id: string, options?: RequestOptions): Promise<void> {
    const url = `${this.apiUrl}/v1/webhooks/${encodeURIComponent(id)}`;
    await this.request("DELETE", url, VoidResponseSchema, {
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
  }

  /** Pause deliveries for a webhook subscription without deleting it. */
  async pauseWebhook(
    id: string,
    options?: RequestOptions,
  ): Promise<WebhookStatusResponse> {
    return this.setWebhookPauseState(id, "pause", options);
  }

  /** Resume deliveries for a previously paused webhook subscription. */
  async resumeWebhook(
    id: string,
    options?: RequestOptions,
  ): Promise<WebhookStatusResponse> {
    return this.setWebhookPauseState(id, "resume", options);
  }

  private async setWebhookPauseState(
    id: string,
    action: "pause" | "resume",
    options?: RequestOptions,
  ): Promise<WebhookStatusResponse> {
    const url = `${this.apiUrl}/v1/webhooks/${encodeURIComponent(id)}/${action}`;
    return this.request("PATCH", url, WebhookStatusResponseSchema, {
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
  }

  /**
   * Rotate a webhook subscription's signing secret.
   *
   * The previous secret remains valid for the overlap window described by
   * {@link verifySignature}'s multi-token header handling — update your
   * receiver to the new `secret` before the old one is fully retired.
   */
  async rotateWebhookSecret(
    id: string,
    options?: RequestOptions,
  ): Promise<RotateWebhookSecretResponse> {
    const url = `${this.apiUrl}/v1/webhooks/${encodeURIComponent(id)}/rotate-secret`;
    const idempotencyKey = options?.idempotencyKey ?? crypto.randomUUID();
    return this.request("POST", url, RotateWebhookSecretResponseSchema, {
      idempotencyKey,
      retry: options?.retry,
      timeoutMs: options?.timeoutMs,
    });
  }
}
