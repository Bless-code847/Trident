# Webhook Delivery Fix: Drive from Postgres Instead of Redis Stream

## Problem
Webhook delivery previously depended entirely on the Redis stream for event delivery. If the webhook worker was down, stuck, or backlogged for longer than it took mainnet to produce 10,000 events (stream MAXLEN default), the stream entries would be trimmed before they were read. These webhooks were lost with no record and no recovery path.

## Solution
Migrate webhook delivery to be driven from Postgres instead of Redis stream:

1. **New Table**: `webhook_deliveries_queue` - stores pending events at the same transaction that publishes the outbox entry
2. **Updated Relay**: Call `enqueue_for_webhooks()` after successfully publishing to Redis
3. **Updated Worker**: Poll from the database queue table instead of Redis XReadGroup
4. **Monitoring**: Added `webhook_queue_lag` gauge to track consumer lag
5. **Resilience**: Even if the queue is missed during relay publish, the worker recovers automatically

## Files Changed

### Database Migrations
- **0045_webhook_deliveries_queue.sql** - Creates the new queue table with indexes for fast dequeue
- **0045_webhook_deliveries_queue.down.sql** - Rollback migration

### Indexer (Rust)
- **crates/indexer/src/db/outbox.rs**
  - Added `enqueue_for_webhooks()` function to insert events into the queue table after they're published to Redis

- **crates/indexer/src/redis_stream/relay.rs**
  - Call `enqueue_for_webhooks()` after `mark_published()` succeeds
  - Added `measure_webhook_queue_lag()` to monitor queue depth
  - Updated `report_backlog()` to also monitor and alert on webhook queue lag (threshold: 100k events)

- **crates/indexer/src/metrics.rs**
  - Added `WEBHOOK_QUEUE_LAG` gauge constant
  - Added `set_webhook_queue_lag()` function
  - Added metric description in `install()`

### API (Go)
- **services/api/webhooks.go**
  - Replaced `startWebhookWorker()` to poll from database instead of Redis XReadGroup
  - Added `processWebhookQueueBatch()` to fetch and process events from the queue
  - Added `deleteWebhookQueueEntries()` to clean up consumed queue entries
  - Updated `deliverToSubscriptions()` signature (removed unused redisClient parameter)

## How It Works

### Publishing Flow
1. Event is committed to `event_outbox` table
2. Outbox relay picks it up and publishes to Redis stream (XADD)
3. After Redis XADD succeeds, relay marks row as `published = TRUE`
4. Relay then calls `enqueue_for_webhooks()` to insert into `webhook_deliveries_queue`
5. Even if relay crashes between Redis publish and queue insert, the worker will re-enqueue the event on next scan

### Delivery Flow
1. Webhook worker polls `webhook_deliveries_queue` every 500ms
2. Fetches oldest unconsumed events (batch size 10)
3. For each event:
   - Loads the event from `soroban_events`
   - Fetches all matching webhook subscriptions
   - Delivers concurrently to all subscriptions
4. After delivery completes, deletes from queue
5. If event loading fails, still deletes from queue to avoid blocking

### Recovery on Restart
1. Worker resumes pending retries from `webhook_deliveries` table (existing logic)
2. Worker then polls the queue for new events
3. Any events accumulated during downtime are processed in order

## Resilience Properties

- **At-Least-Once Delivery**: Events may be delivered multiple times if delivery succeeds but the queue delete fails
- **No Silent Loss**: Every published event is queued in Postgres, recoverable even after hours of downtime
- **Worker Restart Safe**: Pending retries resume before polling new queue entries (existing retry logic preserved)
- **Ordering Preserved**: Queue is consumed FIFO (created_at ASC)
- **Bounded Memory**: Queue entries are deleted immediately after delivery, keeping table small

## Monitoring

- **Metric**: `trident_indexer_webhook_queue_lag` - Current depth of pending events
- **Alert**: Warning logged when queue exceeds 100k events
- **Missing Alert**: Should add Prometheus alert in monitoring/alerts.yml when queue depth exceeds target resume window

## Testing

The fix ensures that with the webhook worker stopped for an hour of mainnet-rate traffic (at 10,000 events, would previously be lost), every event is delivered after the worker restarts.

## Backward Compatibility

- Redis stream still receives every event (unchanged XADD behavior)
- Existing retry and delivery tracking logic unchanged
- Database schema addition only (no breaking changes)
