# trident-indexer

Python client SDK for the [Trident](https://github.com/Telocel-Labs/Trident) Soroban event indexer.

```
pip install trident-indexer
```

## Sync usage

```python
from trident_indexer import TridentClient

client = TridentClient(
    api_url="https://api.trident.example.com",
    api_key="your-api-key",
    network="mainnet",
)

# Query events
page = client.query_events(contract_id="CABC...", topic_0="transfer", limit=10)
for event in page.events:
    print(event.id, event.data)

# Fetch a single event
event = client.get_event_by_id("550e8400-e29b-41d4-a716-446655440000")

# Real-time subscription
handle = client.subscribe_to_contract("CABC...", on_event=lambda e: print(e))
# ... later:
handle.close()
```

## Batch get, stats, health, webhooks (parity with Go/Rust)

```python
# Iterate every historical event matching a filter, following pagination
# automatically. Note: this is a *sync generator over paginated REST
# results*, distinct from AsyncTridentClient.iter_events (an async
# generator over a real-time WebSocket subscription) -- same name, two
# different things, matching Go's AllEvents / Rust's iter_events for this
# (sync, REST) client specifically.
for event in client.iter_events(contract_id="CABC..."):
    print(event.id)

# Fetch multiple events by id in one request (100-id limit, enforced client-side)
result = client.batch_get_events(["id1", "id2", "id3"])
print(result.events, result.missing)

# Indexer and contract stats, liveness
stats = client.get_indexer_stats()
contract_stats = client.get_contract_stats(from_ledger=100, to_ledger=200)
health = client.get_health()  # {"status": "ok"}

# Webhook subscription management
created = client.create_webhook("CABC...", "https://example.com/hook", topic_0="transfer")
print(created.secret)  # shown only once -- store it

page = client.list_webhooks(limit=50)
client.pause_webhook(created.id)
client.resume_webhook(created.id)
rotated = client.rotate_webhook_secret(created.id)
client.delete_webhook(created.id)

# Webhook delivery history and dead letters
deliveries = client.get_webhook_deliveries(created.id)
dead_letters = client.list_webhook_dead_letters(created.id)
if dead_letters:
    replay = client.replay_webhook_dead_letter(created.id, str(dead_letters[0].id))
    print(replay.success, replay.status)
```

## Async usage

```python
import asyncio
from trident_indexer import AsyncTridentClient

async def main():
    async with AsyncTridentClient(
        api_url="https://api.trident.example.com",
        api_key="your-api-key",
    ) as client:
        page = await client.query_events(contract_id="CABC...")
        event = await client.get_event_by_id("550e8400-...")

        # Async generator for real-time events
        async for event in client.iter_events("CABC..."):
            print(event)

asyncio.run(main())
```

## Error handling

```python
from trident_indexer import TridentApiError

try:
    event = client.get_event_by_id("missing-id")
except TridentApiError as e:
    print(e.status, e.code, str(e))  # 404 NOT_FOUND event not found
```

## Regenerating OpenAPI models

See [docs/sdk-regeneration.md](../../docs/sdk-regeneration.md) for the full cross-SDK procedure (regenerating all SDKs together, version consistency, testing after regeneration). Quick version — install the generator dependency once with `python3 -m pip install PyYAML`, then run:

```bash
python3 scripts/generate_sdk_models.py --language python
```

## Configuration

`api_url` and `api_key` can be passed explicitly or supplied via environment
variables. An explicit constructor argument always takes precedence:

| Argument  | Environment variable | 
|-----------|-----------------------|
| `api_url` | `TRIDENT_BASE_URL`     |
| `api_key` | `TRIDENT_API_KEY`      |

```python
# Reads TRIDENT_API_KEY / TRIDENT_BASE_URL from the environment
client = TridentClient()
```

If neither an explicit value nor the environment variable is set,
construction raises `TridentConfigError` with a clear message. The API key
is never logged or included in `repr()`/error output — it is always
redacted (e.g. `***a1b2`).
