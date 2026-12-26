-- Pinterest: connected accounts, boards, scheduled Pins, trend trackers, analytics snapshots

CREATE TABLE pinterest_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  env text NOT NULL DEFAULT 'production',          -- production | sandbox
  pinterest_user_id text NOT NULL,
  username text NOT NULL,
  business_name text,
  profile_image text,
  account_type text,                                -- PINNER | BUSINESS
  website_url text,
  brand_notes text NOT NULL DEFAULT '',
  follower_count integer,
  following_count integer,
  monthly_views bigint,
  board_count integer,
  pin_count integer,
  access_token_enc text NOT NULL,
  refresh_token_enc text,
  token_expires_at timestamptz,
  refresh_expires_at timestamptz,
  scopes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active',            -- active | token_expired | error
  status_message text,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pinterest_user_id, env)
);
CREATE INDEX pinterest_accounts_ws_idx ON pinterest_accounts(workspace_id);

CREATE TABLE pinterest_boards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES pinterest_accounts(id) ON DELETE CASCADE,
  board_id text NOT NULL,
  name text NOT NULL,
  description text,
  privacy text,
  pin_count integer,
  follower_count integer,
  image_url text,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, board_id)
);

CREATE TABLE pinterest_pins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES pinterest_accounts(id) ON DELETE CASCADE,
  board_id text NOT NULL,
  board_name text,
  board_section_id text,
  media_type text NOT NULL,                          -- image | carousel | video
  media_urls text[] NOT NULL,
  cover_image_url text,
  title text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  link text,
  alt_text text,
  ai_disclosure text[] NOT NULL DEFAULT '{}',        -- AI_MODIFIED | SYNTHETIC_PERFORMER
  keywords text[] NOT NULL DEFAULT '{}',             -- target keywords (for the user's planning)
  scheduled_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled',          -- draft | scheduled | publishing | published | failed | cancelled
  source text NOT NULL DEFAULT 'manual',             -- manual | ai | mcp
  media_upload_id text,                              -- Pinterest media id of an uploaded video
  pinterest_pin_id text,
  pin_url text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pinterest_pins_ws_time_idx ON pinterest_pins(workspace_id, scheduled_at DESC);
CREATE INDEX pinterest_pins_account_idx ON pinterest_pins(account_id, status);

-- Trend trackers: a saved Pinterest Trends query that is captured once a day
CREATE TABLE pinterest_trend_trackers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid REFERENCES pinterest_accounts(id) ON DELETE SET NULL,
  name text NOT NULL,
  region text NOT NULL DEFAULT 'US',
  trend_type text NOT NULL DEFAULT 'growing',        -- growing | monthly | yearly | seasonal
  interests text[] NOT NULL DEFAULT '{}',
  genders text[] NOT NULL DEFAULT '{}',
  ages text[] NOT NULL DEFAULT '{}',
  include_keywords text[] NOT NULL DEFAULT '{}',
  max_results integer NOT NULL DEFAULT 50,
  active boolean NOT NULL DEFAULT true,
  capture_hour integer NOT NULL DEFAULT 6,
  timezone text NOT NULL DEFAULT 'UTC',
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_status text,                                  -- ok | failed
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pinterest_trend_trackers_ws_idx ON pinterest_trend_trackers(workspace_id);

CREATE TABLE pinterest_trend_snapshots (
  id bigserial PRIMARY KEY,
  tracker_id uuid NOT NULL REFERENCES pinterest_trend_trackers(id) ON DELETE CASCADE,
  captured_on date NOT NULL,
  keyword text NOT NULL,
  rank integer NOT NULL,
  pct_growth_wow integer,
  pct_growth_mom integer,
  pct_growth_yoy integer,
  time_series jsonb,
  demographics jsonb,
  captured_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tracker_id, captured_on, keyword)
);
CREATE INDEX pinterest_trend_snapshots_kw_idx ON pinterest_trend_snapshots(tracker_id, keyword, captured_on);

-- Account-level daily metrics kept beyond Pinterest's 90-day window
CREATE TABLE pinterest_daily_metrics (
  account_id uuid NOT NULL REFERENCES pinterest_accounts(id) ON DELETE CASCADE,
  date date NOT NULL,
  impressions bigint,
  engagements bigint,
  saves bigint,
  pin_clicks bigint,
  outbound_clicks bigint,
  data_status text,
  PRIMARY KEY (account_id, date)
);

-- Per-Pin totals for the last 30 days (refreshed daily), the base for board totals
CREATE TABLE pinterest_pin_stats (
  account_id uuid NOT NULL REFERENCES pinterest_accounts(id) ON DELETE CASCADE,
  pin_id text NOT NULL,
  board_id text,
  title text,
  description text,
  image_url text,
  link text,
  pin_created_at timestamptz,
  impressions bigint NOT NULL DEFAULT 0,
  saves bigint NOT NULL DEFAULT 0,
  pin_clicks bigint NOT NULL DEFAULT 0,
  outbound_clicks bigint NOT NULL DEFAULT 0,
  comments bigint NOT NULL DEFAULT 0,
  reactions bigint NOT NULL DEFAULT 0,
  period_days integer NOT NULL DEFAULT 30,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, pin_id)
);

ALTER TABLE oauth_states ADD COLUMN provider text NOT NULL DEFAULT 'instagram';
ALTER TABLE oauth_states ADD COLUMN env text;
