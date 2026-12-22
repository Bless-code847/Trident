-- Migration 0045: webhook delivery queue driven by Postgres instead of Redis stream
-- (issue: webhook delivery depends on Redis stream retention)
--
-- Previously: webhook delivery relied on XADD to Redis; if worker was down
-- longer than the stream MAXLEN, events were lost with no record.
--
-- Now: a webhook_deliveries_queue table is written at the same transaction
-- that publishes the outbox entry. The worker pulls from Postgres, not Redis.
-- Redis is used only as a wake-up signal to avoid polling.
--
-- This table gets consumed (deleted) by the webhook worker as events are
-- delivered, so it stays compact. If the worker is down for an hour of traffic,
-- every event is recoverable when it restarts.

CREATE TABLE webhook_deliveries_queue (
    id BIGSERIAL PRIMARY KEY,
    event_id UUID NOT NULL,
    network TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    
    -- Indexed for efficient dequeue: oldest unconsumed events first
    UNIQUE (event_id, network)
);

CREATE INDEX idx_webhook_deliveries_queue_created
    ON webhook_deliveries_queue (created_at ASC);

-- For fast checks of "is there work" (before polling the full queue)
CREATE INDEX idx_webhook_deliveries_queue_exists
    ON webhook_deliveries_queue (id)
    WHERE created_at > NOW() - INTERVAL '1 hour';
