-- Competitor outlier tracker: niches, competitor pages, their posts and scan history.

CREATE TABLE competitor_niches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  keywords text[] NOT NULL DEFAULT '{}',        -- search terms used to find pages (Apify profile search)
  hashtags text[] NOT NULL DEFAULT '{}',        -- hashtags whose post owners become candidates (Apify hashtag search)
  target_count integer NOT NULL DEFAULT 10,     -- how many competitor pages to keep
  min_followers integer NOT NULL DEFAULT 1000,
  max_followers integer,
  scan_days smallint[] NOT NULL DEFAULT '{1,4}', -- 0 = Sunday ... 6 = Saturday, in timezone
  scan_hour smallint NOT NULL DEFAULT 9,        -- local hour 0-23
  timezone text NOT NULL DEFAULT 'Asia/Qatar',
  posts_per_scan integer NOT NULL DEFAULT 30,   -- latest posts read per competitor per scan
  outlier_threshold numeric NOT NULL DEFAULT 3, -- a post is an outlier at this many times the account's median
  min_post_age_hours integer NOT NULL DEFAULT 24,
  source_account_id uuid REFERENCES ig_accounts(id) ON DELETE SET NULL, -- account used for Business Discovery
  active boolean NOT NULL DEFAULT true,
  discovery_status text NOT NULL DEFAULT 'idle', -- idle | queued | running | done | error
  discovery_message text,
  last_discovery_at timestamptz,
  scan_status text NOT NULL DEFAULT 'idle',      -- idle | queued | running | done | error
  scan_message text,
  last_scan_at timestamptz,
  next_scan_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE competitors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  niche_id uuid NOT NULL REFERENCES competitor_niches(id) ON DELETE CASCADE,
  username text NOT NULL,
  ig_user_id text,
  name text,
  biography text,
  website text,
  profile_picture_url text,
  followers_count integer,
  follows_count integer,
  media_count integer,
  is_business boolean,
  category text,
  source text NOT NULL DEFAULT 'manual',       -- manual | apify_search | apify_hashtag | mcp
  status text NOT NULL DEFAULT 'active',       -- active | paused | not_found | private | error
  status_message text,
  data_source text,                            -- official | apify (last successful scan)
  median_engagement numeric,
  median_views numeric,
  last_scanned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX competitors_niche_username ON competitors (niche_id, lower(username));

CREATE TABLE competitor_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  competitor_id uuid NOT NULL REFERENCES competitors(id) ON DELETE CASCADE,
  niche_id uuid NOT NULL REFERENCES competitor_niches(id) ON DELETE CASCADE,
  media_id text NOT NULL,                      -- Instagram media id, or shortcode when only that is known
  shortcode text,
  permalink text,
  media_type text,                             -- IMAGE | VIDEO | CAROUSEL_ALBUM
  product_type text,                           -- FEED | REELS | ...
  caption text,
  hashtags text[] NOT NULL DEFAULT '{}',
  mentions text[] NOT NULL DEFAULT '{}',
  posted_at timestamptz,
  like_count integer,
  comments_count integer,
  view_count integer,
  engagement integer NOT NULL DEFAULT 0,       -- likes + comments
  engagement_rate numeric,                     -- engagement / followers
  media_url text,
  thumbnail_url text,
  metric text,                                 -- views | engagement (what the score is based on)
  outlier_score numeric,                       -- metric / account median
  is_outlier boolean NOT NULL DEFAULT false,
  outlier_since timestamptz,
  data_source text,                            -- official | apify
  raw jsonb,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (competitor_id, media_id)
);
CREATE INDEX competitor_posts_outliers ON competitor_posts (niche_id, is_outlier, outlier_score DESC);
CREATE INDEX competitor_posts_posted ON competitor_posts (competitor_id, posted_at DESC);

CREATE TABLE competitor_scans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  niche_id uuid NOT NULL REFERENCES competitor_niches(id) ON DELETE CASCADE,
  kind text NOT NULL,                          -- discovery | scan
  trigger text NOT NULL DEFAULT 'manual',      -- manual | schedule | mcp
  status text NOT NULL DEFAULT 'running',      -- running | done | partial | error
  profiles_checked integer NOT NULL DEFAULT 0,
  competitors_added integer NOT NULL DEFAULT 0,
  posts_saved integer NOT NULL DEFAULT 0,
  outliers_found integer NOT NULL DEFAULT 0,
  official_calls integer NOT NULL DEFAULT 0,
  apify_runs integer NOT NULL DEFAULT 0,
  apify_cost_usd numeric NOT NULL DEFAULT 0,
  message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX competitor_scans_niche ON competitor_scans (niche_id, started_at DESC);

-- Fix: a recurring job re-enqueues itself while it is still 'running', so the dedupe index must only cover
-- pending jobs. Before this, maintenance.daily and accounts.refresh_tokens only ran again after a restart.
DROP INDEX IF EXISTS jobs_dedupe_idx;
CREATE UNIQUE INDEX jobs_dedupe_idx ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'pending';
