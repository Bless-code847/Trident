"""Tests for batch get, stats, health, webhook management, and dead letters
(issues #1017, #1018)."""

import json
import pytest
from unittest.mock import MagicMock, patch

from trident_indexer import (
    TridentClient,
    TridentApiError,
    BatchEventsResult,
    IndexerStats,
    PaginatedContractStats,
    WebhookSubscription,
    CreateWebhookResult,
    PaginatedWebhooks,
    RotateWebhookSecretResult,
    WebhookDelivery,
    WebhookReplayResult,
)
from tests.conftest import API_URL, API_KEY, RAW_EVENT


def make_response(status_code: int, json_body=None, content: bytes = b"{}") -> MagicMock:
    resp = MagicMock()
    resp.ok = status_code < 400
    resp.status_code = status_code
    resp.json.return_value = json_body
    resp.text = json.dumps(json_body) if json_body is not None else ""
    resp.content = content
    return resp


def make_client() -> TridentClient:
    return TridentClient(api_url=API_URL, api_key=API_KEY)


class TestIterEvents:
    def test_follows_cursor_across_pages(self):
        client = make_client()
        page1 = {"events": [RAW_EVENT], "next_cursor": "c2", "has_more": True}
        page2 = {"events": [RAW_EVENT], "next_cursor": None, "has_more": False}
        responses = [make_response(200, page1), make_response(200, page2)]
        with patch.object(client._session, "get", side_effect=responses):
            events = list(client.iter_events(contract_id="CABC"))
        assert len(events) == 2

    def test_stops_when_no_more_pages(self):
        client = make_client()
        page = {"events": [], "next_cursor": None, "has_more": False}
        with patch.object(client._session, "get", return_value=make_response(200, page)):
            events = list(client.iter_events())
        assert events == []


class TestBatchGetEvents:
    def test_returns_events_and_missing(self):
        client = make_client()
        body = {"events": [RAW_EVENT], "missing": ["ghost-id"]}
        with patch.object(client._session, "request", return_value=make_response(200, body)):
            result = client.batch_get_events(["id1", "ghost-id"])
        assert isinstance(result, BatchEventsResult)
        assert len(result.events) == 1
        assert result.missing == ["ghost-id"]

    def test_empty_input_short_circuits(self):
        client = make_client()
        with patch.object(client._session, "request") as mock_request:
            result = client.batch_get_events([])
        mock_request.assert_not_called()
        assert result.events == []
        assert result.missing == []

    def test_rejects_over_100_ids_client_side(self):
        client = make_client()
        with patch.object(client._session, "request") as mock_request:
            with pytest.raises(ValueError):
                client.batch_get_events([f"id{i}" for i in range(101)])
        mock_request.assert_not_called()


class TestStatsAndHealth:
    def test_get_indexer_stats(self):
        client = make_client()
        body = {
            "status": "healthy",
            "network": "mainnet",
            "last_ledger_indexed": 100,
            "chain_tip_ledger": 101,
            "lag_ledgers": 1,
            "lag_seconds_estimated": 5.0,
            "events_indexed_total": 1000,
            "events_last_poll": 10,
            "avg_poll_duration_ms": 50,
            "last_poll_at": "2026-01-01T00:00:00Z",
        }
        with patch.object(client._session, "get", return_value=make_response(200, body)):
            stats = client.get_indexer_stats()
        assert isinstance(stats, IndexerStats)
        assert stats.status == "healthy"
        assert stats.chain_tip_ledger == 101

    def test_get_contract_stats(self):
        client = make_client()
        body = {
            "contracts": [
                {
                    "contract_id": "CABC",
                    "event_count": 5,
                    "last_seen_ledger": 100,
                    "last_seen_at": "2026-01-01T00:00:00Z",
                    "invocation_count": 2,
                    "total_fee_charged": 1000,
                    "avg_fee_charged": 500.0,
                    "avg_cpu_instructions": 1.0,
                    "avg_read_bytes": 2.0,
                    "avg_write_bytes": 3.0,
                }
            ],
            "from_ledger": 1,
            "to_ledger": 100,
            "network": "mainnet",
            "generated_at": "2026-01-01T00:00:00Z",
            "has_more": False,
            "next_cursor": None,
        }
        with patch.object(client._session, "get", return_value=make_response(200, body)) as mock_get:
            result = client.get_contract_stats(from_ledger=1, to_ledger=100, limit=10)
        assert isinstance(result, PaginatedContractStats)
        assert len(result.contracts) == 1
        assert result.contracts[0].contract_id == "CABC"
        _, kwargs = mock_get.call_args
        assert kwargs["params"]["from_ledger"] == 1
        assert kwargs["params"]["to_ledger"] == 100
        assert kwargs["params"]["limit"] == 10

    def test_get_health(self):
        client = make_client()
        with patch.object(client._session, "get", return_value=make_response(200, {"status": "ok"})):
            result = client.get_health()
        assert result == {"status": "ok"}


class TestWebhookManagement:
    def test_create_webhook(self):
        client = make_client()
        body = {
            "id": "wh1",
            "secret": "whsec_abc",
            "targetUrl": "https://example.com/hook",
            "contractId": "CABC",
            "network": "mainnet",
        }
        with patch.object(client._session, "request", return_value=make_response(201, body)) as mock_request:
            result = client.create_webhook("CABC", "https://example.com/hook", topic_0="transfer")
        assert isinstance(result, CreateWebhookResult)
        assert result.secret == "whsec_abc"
        args, kwargs = mock_request.call_args
        assert args[0] == "POST"
        assert kwargs["json"]["contractId"] == "CABC"
        assert kwargs["json"]["topic0"] == "transfer"

    def test_list_webhooks(self):
        client = make_client()
        body = {
            "webhooks": [
                {
                    "id": "wh1",
                    "contractId": "CABC",
                    "network": "mainnet",
                    "targetUrl": "https://example.com/hook",
                    "topic0": None,
                    "apiKeyId": None,
                    "createdAt": "2026-01-01T00:00:00Z",
                    "pausedAt": None,
                }
            ],
            "has_more": False,
            "next_cursor": None,
        }
        with patch.object(client._session, "get", return_value=make_response(200, body)):
            result = client.list_webhooks()
        assert isinstance(result, PaginatedWebhooks)
        assert len(result.webhooks) == 1
        assert isinstance(result.webhooks[0], WebhookSubscription)
        assert result.webhooks[0].target_url == "https://example.com/hook"

    def test_delete_webhook_returns_none_on_204(self):
        client = make_client()
        with patch.object(
            client._session, "request", return_value=make_response(204, None, content=b"")
        ) as mock_request:
            result = client.delete_webhook("wh1")
        assert result is None
        args, _ = mock_request.call_args
        assert args[0] == "DELETE"

    def test_pause_and_resume_webhook(self):
        client = make_client()
        with patch.object(client._session, "request", return_value=make_response(200, {"status": "paused"})):
            assert client.pause_webhook("wh1") == "paused"
        with patch.object(client._session, "request", return_value=make_response(200, {"status": "resumed"})):
            assert client.resume_webhook("wh1") == "resumed"

    def test_rotate_webhook_secret(self):
        client = make_client()
        body = {"id": "wh1", "secret": "whsec_new", "previousSecret": "whsec_old"}
        with patch.object(client._session, "request", return_value=make_response(200, body)):
            result = client.rotate_webhook_secret("wh1")
        assert isinstance(result, RotateWebhookSecretResult)
        assert result.secret == "whsec_new"
        assert result.previous_secret == "whsec_old"

    def test_raises_trident_api_error_on_404(self):
        client = make_client()
        error_body = {"error": {"code": "NOT_FOUND", "message": "not found"}}
        with patch.object(client._session, "request", return_value=make_response(404, error_body)):
            with pytest.raises(TridentApiError) as exc_info:
                client.rotate_webhook_secret("missing")
        assert exc_info.value.status == 404


class TestWebhookDeadLetters:
    def test_get_webhook_deliveries_normalizes_null_to_empty_list(self):
        client = make_client()
        with patch.object(client._session, "get", return_value=make_response(200, None)):
            result = client.get_webhook_deliveries("wh1")
        assert result == []

    def test_get_webhook_deliveries_maps_fields(self):
        client = make_client()
        raw = [
            {
                "id": 1,
                "subscriptionId": "wh1",
                "eventId": "evt1",
                "attempt": 1,
                "attempts": 1,
                "status": "delivered",
                "deliveredAt": "2026-01-01T00:00:00Z",
                "success": True,
                "statusCode": 200,
                "responseBody": "ok",
            }
        ]
        with patch.object(client._session, "get", return_value=make_response(200, raw)):
            result = client.get_webhook_deliveries("wh1")
        assert len(result) == 1
        assert isinstance(result[0], WebhookDelivery)
        assert result[0].status_code == 200

    def test_list_webhook_dead_letters(self):
        client = make_client()
        raw = [
            {
                "id": 2,
                "subscriptionId": "wh1",
                "eventId": "evt2",
                "attempt": 5,
                "attempts": 5,
                "status": "dead_lettered",
                "deliveredAt": "2026-01-01T00:00:00Z",
                "success": False,
            }
        ]
        with patch.object(client._session, "get", return_value=make_response(200, raw)):
            result = client.list_webhook_dead_letters("wh1")
        assert len(result) == 1
        assert result[0].success is False

    def test_replay_webhook_dead_letter(self):
        client = make_client()
        body = {
            "success": True,
            "status": "success",
            "attempt": 6,
            "status_code": 200,
            "response_body": "ok",
        }
        with patch.object(client._session, "request", return_value=make_response(200, body)) as mock_request:
            result = client.replay_webhook_dead_letter("wh1", "2")
        assert isinstance(result, WebhookReplayResult)
        assert result.success is True
        assert result.status_code == 200
        args, _ = mock_request.call_args
        assert args[0] == "POST"
        assert "dead-letters/2/replay" in args[1]
