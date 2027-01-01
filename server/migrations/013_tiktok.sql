-- TikTok (TikTok API for Business, Accounts API): connected accounts, scheduled posts, own-post insights,
-- comments and comment auto-replies. Competitor niches get a platform so TikTok pages can be tracked too.

CREATE TABLE tiktok_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  open_id text NOT NULL UNIQUE,                     -- business_id for every Accounts API call
  username text NOT NULL DEFAULT '',
  display_name text,
  profile_image text,
  bio text,
  profile_deep_link text,
  is_business_account boolean,
  has_advanced_access boolean,
  is_verified boolean,
  followers_count integer,
  following_count integer,
  total_likes bigint,
  videos_count integer,
  audience jsonb,                                   -- latest demographics (ages, genders, countries, cities)
  brand_notes text NOT NULL DEFAULT '',
  access_token_enc text NOT NULL,
  refresh_token_enc text,
  token_expires_at timestamptz,
  refresh_expires_at timestamptz,
  scopes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active',            -- active | token_expired | error
  status_message text,
  post_tracking boolean NOT NULL DEFAULT true,
  automation_enabled boolean NOT NULL DEFAULT true,
  videos_synced_at timestamptz,
  insights_synced_at timestamptz,
  comments_checked_at timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tiktok_accounts_ws_idx ON tiktok_accounts(workspace_id);

CREATE TABLE tiktok_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES tiktok_accounts(id) ON DELETE CASCADE,
  post_type text NOT NULL,                          -- video | photo
  media_urls text[] NOT NULL,
  media_ids uuid[],                                 -- igauto posting media (media_files) per url, or NULL
  caption text NOT NULL DEFAULT '',
  title text,                                       -- photo posts only (<= 90)
  privacy_level text,                               -- photo posts: PUBLIC_TO_EVERYONE | MUTUAL_FOLLOW_FRIENDS | FOLLOWER_OF_CREATOR | SELF_ONLY
  photo_cover_index integer NOT NULL DEFAULT 0,
  thumbnail_offset_ms integer,
  disable_comment boolean NOT NULL DEFAULT false,
  disable_duet boolean NOT NULL DEFAULT false,
  disable_stitch boolean NOT NULL DEFAULT false,
  auto_add_music boolean NOT NULL DEFAULT false,
  is_ai_generated boolean NOT NULL DEFAULT false,
  is_brand_organic boolean NOT NULL DEFAULT false,
  is_branded_content boolean NOT NULL DEFAULT false,
  upload_to_draft boolean NOT NULL DEFAULT false,   -- send to the creator's TikTok inbox instead of posting
  scheduled_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled',         -- scheduled | publishing | processing | published | sent_to_inbox | failed | cancelled
  source text NOT NULL DEFAULT 'manual',            -- manual | mcp
  publish_id text,                                  -- share_id from TikTok
  post_id text,                                     -- TikTok post (item) id once public
  share_url text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  published_at timestamptz,
  first_comment text,
  first_comment_status text,                        -- NULL | pending | posted | failed
  first_comment_id text,
  first_comment_error text,
  first_comment_at timestamptz,
  first_comment_attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tiktok_posts_ws_time_idx ON tiktok_posts(workspace_id, scheduled_at DESC);
CREATE INDEX tiktok_posts_publish_idx ON tiktok_posts(publish_id);

-- Own posts as TikTok reports them (lifetime metrics, 24-48h behind), refreshed by the insights job
CREATE TABLE tiktok_videos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES tiktok_accounts(id) ON DELETE CASCADE,
  item_id text NOT NULL,
  media_type text,                                  -- VIDEO | PHOTO
  caption text,
  create_time timestamptz,
  thumbnail_url text,
  share_url text,
  embed_url text,
  duration numeric,
  is_ai_generated boolean,
  video_views bigint,
  reach bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  favorites bigint,
  total_time_watched numeric,
  average_time_watched numeric,
  full_video_watched_rate numeric,
  new_followers integer,
  profile_views integer,
  insights jsonb,                                   -- retention, impression sources, audience, clicks ...
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, item_id)
);
CREATE INDEX tiktok_videos_time_idx ON tiktok_videos(account_id, create_time DESC);

CREATE TABLE tiktok_video_snapshots (
  id bigserial PRIMARY KEY,
  video_id uuid NOT NULL REFERENCES tiktok_videos(id) ON DELETE CASCADE,
  taken_at timestamptz NOT NULL DEFAULT now(),
  video_views bigint,
  reach bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  favorites bigint
);
CREATE INDEX tiktok_video_snapshots_idx ON tiktok_video_snapshots(video_id, taken_at);

CREATE TABLE tiktok_daily_metrics (
  account_id uuid NOT NULL REFERENCES tiktok_accounts(id) ON DELETE CASCADE,
  date date NOT NULL,
  video_views bigint,
  unique_video_views bigint,
  profile_views bigint,
  likes bigint,
  comments bigint,
  shares bigint,
  followers_count bigint,
  new_followers integer,
  lost_followers integer,
  engaged_audience bigint,
  bio_link_clicks integer,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,          -- the whole day as TikTok returned it (audience_activity, clicks ...)
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, date)
);

-- Comments on own posts seen by igauto (webhook or polling), used for the comment inbox and auto-replies
CREATE TABLE tiktok_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES tiktok_accounts(id) ON DELETE CASCADE,
  comment_id text NOT NULL,
  video_id text NOT NULL,
  parent_comment_id text,
  user_id text,
  username text,
  display_name text,
  text text,
  likes integer,
  replies integer,
  status text,                                      -- PUBLIC | HIDDEN ...
  owner boolean NOT NULL DEFAULT false,              -- written by the account itself
  created_at timestamptz,
  seen_at timestamptz NOT NULL DEFAULT now(),
  handled boolean NOT NULL DEFAULT false,            -- automations looked at it
  replied_at timestamptz,
  reply_text text,
  UNIQUE (account_id, comment_id)
);
CREATE INDEX tiktok_comments_recent_idx ON tiktok_comments(account_id, created_at DESC);

CREATE TABLE tiktok_automations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid REFERENCES tiktok_accounts(id) ON DELETE CASCADE,  -- NULL = every TikTok account in the workspace
  name text NOT NULL,
  match_type text NOT NULL DEFAULT 'contains',        -- contains | exact | any
  keywords text[] NOT NULL DEFAULT '{}',
  video_ids text[] NOT NULL DEFAULT '{}',            -- empty = every post
  replies text[] NOT NULL,                           -- one is picked at random (TikTok flags identical replies as spam)
  like_comment boolean NOT NULL DEFAULT false,
  hide_comment boolean NOT NULL DEFAULT false,
  once_per_user boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  fired_count integer NOT NULL DEFAULT 0,
  last_fired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tiktok_automation_runs (
  id bigserial PRIMARY KEY,
  automation_id uuid NOT NULL REFERENCES tiktok_automations(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES tiktok_accounts(id) ON DELETE CASCADE,
  comment_id text NOT NULL,
  video_id text,
  user_id text,
  username text,
  status text NOT NULL,                              -- replied | failed | skipped
  reply_text text,
  reply_comment_id text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (automation_id, comment_id)
);
CREATE INDEX tiktok_automation_runs_user_idx ON tiktok_automation_runs(automation_id, user_id);

-- Competitor tracker: niches are for Instagram or TikTok
ALTER TABLE competitor_niches ADD COLUMN platform text NOT NULL DEFAULT 'instagram';
