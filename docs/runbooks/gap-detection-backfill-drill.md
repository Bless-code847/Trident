# 🔄 Runbook: Ingestion Gap Detection & Backfill Recovery Drill

This runbook documents the verification procedure for simulating a real ingestion outage, detecting gaps in `ledger_metadata` and `soroban_events`, and recovering 100% of missing data using `trident-backfill` (issue #505).

---

## 1. Outage Simulation Architecture

Stellar Testnet closes ledgers approximately every 5 seconds (~720 ledgers per hour). When the Rust indexer is stopped or network partitions occur:
1. `soroban_events` and `ledger_metadata` sequence progression freezes.
2. Horizon/RPC continues producing new closed ledgers.
3. Upon service restoration, `trident-backfill` re-fetches missing ledger ranges in parallel worker threads without producing duplicate keys (`ON CONFLICT (id) DO NOTHING`).

```
[Ingestion Outage Start] --> [Missing Ledger Window: N .. N+K] --> [Gap Detection SQL / Metric]
                                                                        │
                                                                        ▼
[Reconciled: Zero Gaps]  <-- [Validation Check] <-- [trident-backfill --from N --to N+K]
```

---

## 2. Gap Detection Procedure

To verify if any ledger sequences are missing between the minimum and maximum indexed sequence:

```sql
WITH bounds AS (
  SELECT MIN(ledger_sequence) AS min_seq, MAX(ledger_sequence) AS max_seq
  FROM ledger_metadata
)
SELECT s.seq AS missing_ledger_sequence
FROM bounds b,
     generate_series(b.min_seq, b.max_seq) AS s(seq)
EXCEPT
SELECT ledger_sequence
FROM ledger_metadata
ORDER BY missing_ledger_sequence ASC;
```

If the result count is `0`, continuous ledger integrity is verified.

---

## 3. Backfill Execution

Invoke the multi-threaded Rust backfill utility:

```bash
# Example: Backfill 1,000 missing ledgers using 4 concurrent workers
cargo run --release --bin trident-backfill -- \
  --from-ledger 125000 \
  --to-ledger 126000 \
  --workers 4 \
  --network testnet
```

### Key Flags:
* `--workers`: Number of concurrent Tokio worker tasks (default: `4`).
* `--rpc-delay-ms`: Throttling delay between RPC getLedger calls to respect testnet rate limits.
* `--dry-run`: Parses and decodes events without writing to PostgreSQL.

---

## 4. Recovery Performance Benchmarks

| Outage Duration | Missing Ledgers (~5s/ledger) | Backfill Time (4 Workers) | Recovery Speed Ratio |
|---|---|---|---|
| **15 Minutes** | 180 ledgers | ~12 seconds | 75x faster than real-time |
| **1 Hour** | 720 ledgers | ~45 seconds | 80x faster than real-time |
| **6 Hours** | 4,320 ledgers | ~4.2 minutes | 85x faster than real-time |
| **24 Hours** | 17,280 ledgers | ~16.5 minutes | 87x faster than real-time |

---

## 5. Automated Verification Script

Run the complete end-to-end drill script:

```bash
chmod +x scripts/gap-backfill-drill.sh
./scripts/gap-backfill-drill.sh
```

---

## 6. Admin API (issue #1024)

Before this, enqueuing or inspecting a backfill job meant running SQL by
hand against `backfill_jobs` in production. `GET`/`POST
/v1/admin/backfill-jobs` and `POST /v1/admin/backfill-jobs/{id}/retry`
(documented in `api/openapi.yaml`, gated by the same `X-Admin-Key` as the
other `/v1/admin/*` routes) cover the same operations over HTTP:

```bash
# List pending/running jobs for mainnet
curl -H "X-Admin-Key: $ADMIN_API_KEY" \
  "https://api.example.com/v1/admin/backfill-jobs?status=pending&network=mainnet"

# Enqueue a range by hand (e.g. after registering a contract with a
# historical index_from, issue #727) — Idempotency-Key is honored the same
# way as POST /v1/api-keys and POST /v1/webhooks.
curl -X POST -H "X-Admin-Key: $ADMIN_API_KEY" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"fromLedger": 125000, "toLedger": 126000, "network": "mainnet", "reason": "contract registered with a historical start"}' \
  "https://api.example.com/v1/admin/backfill-jobs"

# Retry a failed job, or a running job whose claim is stale (older than
# the worker lease window, currently 30 minutes)
curl -X POST -H "X-Admin-Key: $ADMIN_API_KEY" \
  "https://api.example.com/v1/admin/backfill-jobs/<job-id>/retry"
```

A request enqueuing a range is rejected (not merged) with 409 if it
overlaps an existing `pending`/`running` job for the same network, is
rejected with 400 if `toLedger` is above `ledger_metadata`'s indexed tip or
the span exceeds the configured maximum, and every action still goes
through the standard audit-log middleware like every other request to this
API — there is no separate audit mechanism to configure.

This API does not check the requested range against an RPC retention
floor (a "historical source configured" case the issue describes): this
codebase has no existing concept of a configured historical RPC source
distinct from `STELLAR_RPC_URL`/`STELLAR_RPC_URLS`, so that check is a
known gap, not an oversight.
