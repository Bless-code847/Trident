"""Domain types for the Trident Python SDK."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Optional

Network = Literal["mainnet", "testnet", "futurenet"]


@dataclass(frozen=True)
class SorobanEvent:
    id: str
    contract_id: str
    ledger_sequence: int
    ledger_timestamp: str
    transaction_hash: str
    event_index: int
    event_type: str
    topics: list[str]
    data: Any
    created_at: str

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> "SorobanEvent":
        import json as _json

        data = raw.get("data", "")
        if isinstance(data, str):
            try:
                data = _json.loads(data)
            except (_json.JSONDecodeError, ValueError):
                pass

        return cls(
            id=raw["id"],
            contract_id=raw["contract_id"],
            ledger_sequence=int(raw["ledger_sequence"]),
            ledger_timestamp=raw["ledger_timestamp"],
            transaction_hash=raw["transaction_hash"],
            event_index=int(raw["event_index"]),
            event_type=raw["event_type"],
            topics=list(raw.get("topics", [])),
            data=data,
            created_at=raw["created_at"],
        )


@dataclass
class PaginatedEvents:
    events: list[SorobanEvent] = field(default_factory=list)
    cursor: Optional[str] = None
    has_more: bool = False


# ---------------------------------------------------------------------------
# Batch get, stats, health, webhook management (issue #1017 — parity with
# the Go and Rust SDKs; Go gained batch_get/webhooks in #677, Rust has
# get_health/get_indexer_stats/get_contract_stats/webhooks already).
# ---------------------------------------------------------------------------


@dataclass
class BatchEventsResult:
    """Result of :meth:`TridentClient.batch_get_events`."""

    events: list[SorobanEvent] = field(default_factory=list)
    """Found events, in request order (deduplicated)."""
    missing: list[str] = field(default_factory=list)
    """Ids that are valid UUIDs but not indexed, in request order."""


@dataclass(frozen=True)
class IndexerStats:
    status: str
    network: str
    last_ledger_indexed: Optional[int]
    chain_tip_ledger: Optional[int]
    lag_ledgers: Optional[int]
    lag_seconds_estimated: Optional[float]
    events_indexed_total: Optional[int]
    events_last_poll: Optional[int]
    avg_poll_duration_ms: Optional[int]
    last_poll_at: Optional[str]

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> "IndexerStats":
        return cls(
            status=raw["status"],
            network=raw["network"],
            last_ledger_indexed=raw.get("last_ledger_indexed"),
            chain_tip_ledger=raw.get("chain_tip_ledger"),
            lag_ledgers=raw.get("lag_ledgers"),
            lag_seconds_estimated=raw.get("lag_seconds_estimated"),
            events_indexed_total=raw.get("events_indexed_total"),
            events_last_poll=raw.get("events_last_poll"),
            avg_poll_duration_ms=raw.get("avg_poll_duration_ms"),
            last_poll_at=raw.get("last_poll_at"),
        )


@dataclass(frozen=True)
class ContractStatsSummary:
    contract_id: str
    event_count: int
    last_seen_ledger: int
    last_seen_at: str
    invocation_count: Optional[int]
    total_fee_charged: Optional[int]
    avg_fee_charged: Optional[float]
    avg_cpu_instructions: Optional[float]
    avg_read_bytes: Optional[float]
    avg_write_bytes: Optional[float]

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> "ContractStatsSummary":
        return cls(
            contract_id=raw["contract_id"],
            event_count=raw["event_count"],
            last_seen_ledger=raw["last_seen_ledger"],
            last_seen_at=raw["last_seen_at"],
            invocation_count=raw.get("invocation_count"),
            total_fee_charged=raw.get("total_fee_charged"),
            avg_fee_charged=raw.get("avg_fee_charged"),
            avg_cpu_instructions=raw.get("avg_cpu_instructions"),
            avg_read_bytes=raw.get("avg_read_bytes"),
            avg_write_bytes=raw.get("avg_write_bytes"),
        )


@dataclass
class PaginatedContractStats:
    contracts: list[ContractStatsSummary] = field(default_factory=list)
    from_ledger: int = 0
    to_ledger: int = 0
    network: str = ""
    generated_at: str = ""
    cursor: Optional[str] = None
    has_more: bool = False


@dataclass(frozen=True)
class WebhookSubscription:
    id: str
    contract_id: str
    network: str
    target_url: str
    topic_0: Optional[str]
    api_key_id: Optional[str]
    created_at: str
    paused_at: Optional[str]

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> "WebhookSubscription":
        # The webhook endpoints return camelCase bodies, unlike /v1/events
        # and /v1/stats/*, which are snake_case -- see api/openapi.yaml.
        return cls(
            id=raw["id"],
            contract_id=raw["contractId"],
            network=raw["network"],
            target_url=raw["targetUrl"],
            topic_0=raw.get("topic0"),
            api_key_id=raw.get("apiKeyId"),
            created_at=raw["createdAt"],
            paused_at=raw.get("pausedAt"),
        )


@dataclass(frozen=True)
class CreateWebhookResult:
    id: str
    secret: str
    """Shown only once -- store it to verify incoming deliveries."""
    target_url: str
    contract_id: str
    network: str


@dataclass
class PaginatedWebhooks:
    webhooks: list[WebhookSubscription] = field(default_factory=list)
    cursor: Optional[str] = None
    has_more: bool = False


@dataclass(frozen=True)
class RotateWebhookSecretResult:
    id: str
    secret: str
    """The new primary signing secret."""
    previous_secret: str
    """The demoted secret, valid as secondary during the overlap window."""


@dataclass(frozen=True)
class WebhookDelivery:
    """One delivery attempt, returned by both the deliveries and dead-letters
    listings (issue #1018)."""

    id: int
    subscription_id: str
    event_id: str
    attempt: int
    attempts: int
    status: str
    delivered_at: str
    success: bool
    status_code: Optional[int] = None
    response_body: Optional[str] = None

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> "WebhookDelivery":
        return cls(
            id=raw["id"],
            subscription_id=raw["subscriptionId"],
            event_id=raw["eventId"],
            attempt=raw["attempt"],
            attempts=raw["attempts"],
            status=raw["status"],
            delivered_at=raw["deliveredAt"],
            success=raw["success"],
            status_code=raw.get("statusCode"),
            response_body=raw.get("responseBody"),
        )


@dataclass(frozen=True)
class WebhookReplayResult:
    """Result of replaying one dead-lettered delivery (issue #1018). Note:
    this endpoint's response body is snake_case, unlike every other webhook
    endpoint -- see api/openapi.yaml's note on WebhookReplayResponse."""

    success: bool
    status: str
    attempt: int
    status_code: int
    """0 when no HTTP response occurred."""
    response_body: str
    """Truncated to 500 characters by the server."""

    @classmethod
    def from_api(cls, raw: dict[str, Any]) -> "WebhookReplayResult":
        return cls(
            success=raw["success"],
            status=raw["status"],
            attempt=raw["attempt"],
            status_code=raw["status_code"],
            response_body=raw["response_body"],
        )
