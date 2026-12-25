-- Migration 0046: backfill_jobs.reason (issue #1024)
--
-- The admin backfill-jobs API (POST /v1/admin/backfill-jobs) lets an
-- operator enqueue a range by hand and requires a `reason` in the request
-- body so a later audit of the job queue says *why* a range was
-- re-enqueued, not just when and by what range. Nullable because jobs the
-- indexer's own gap scan enqueues (crates/indexer) carry no reason.

ALTER TABLE backfill_jobs
    ADD COLUMN IF NOT EXISTS reason TEXT;
