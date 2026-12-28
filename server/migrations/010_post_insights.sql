-- Per-post insight history: igauto snapshots each recent post's Instagram insights on a schedule
-- (hourly for the first 48 hours, every 6 hours until day 7, daily until day 30), so views per hour
-- and views after 1h / 3h / 24h ... can be shown. Instagram itself only gives lifetime totals per post.
CREATE TABLE IF NOT EXISTS tracked_media (
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  media_id text NOT NULL,
  media_type text,
  product_type text,
  posted_at timestamptz,
  permalink text,
  caption text,
  thumbnail_url text,
  tracking_since timestamptz NOT NULL DEFAULT now(),
  last_snapshot_at timestamptz,
  next_snapshot_at timestamptz,
  snapshot_count int NOT NULL DEFAULT 0,
  last_error text,
  PRIMARY KEY (account_id, media_id)
);
CREATE INDEX IF NOT EXISTS tracked_media_due ON tracked_media (next_snapshot_at) WHERE next_snapshot_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS media_insight_snapshots (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  media_id text NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  age_hours numeric,
  views bigint,
  reach bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  saved bigint,
  total_interactions bigint,
  follows bigint,
  avg_watch_time_ms numeric,
  skip_rate numeric,
  metrics jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS media_insight_snapshots_media ON media_insight_snapshots (account_id, media_id, captured_at);

ALTER TABLE ig_accounts ADD COLUMN IF NOT EXISTS post_tracking boolean NOT NULL DEFAULT true;
ALTER TABLE ig_accounts ADD COLUMN IF NOT EXISTS media_checked_at timestamptz;
