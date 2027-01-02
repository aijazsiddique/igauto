-- YouTube (YouTube Data API v3 + YouTube Analytics API, Google OAuth): connected channels, scheduled uploads,
-- own-video insights, comments and comment auto-replies. Competitor niches can track YouTube channels too
-- (official Data API, no Apify). YouTube has no DMs in its API.

CREATE TABLE youtube_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id text NOT NULL UNIQUE,                  -- UC...
  title text NOT NULL DEFAULT '',
  handle text,                                      -- @handle (customUrl), without @
  description text,
  thumbnail_url text,
  country text,
  published_at timestamptz,
  uploads_playlist_id text,
  subscriber_count bigint,
  hidden_subscriber_count boolean,
  view_count bigint,
  video_count integer,
  made_for_kids boolean,
  audience jsonb,                                   -- ages/genders, countries, traffic sources (last 28 days)
  brand_notes text NOT NULL DEFAULT '',
  access_token_enc text NOT NULL,
  refresh_token_enc text,
  token_expires_at timestamptz,
  scopes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active',            -- active | token_expired | error
  status_message text,
  post_tracking boolean NOT NULL DEFAULT true,
  automation_enabled boolean NOT NULL DEFAULT true,
  videos_synced_at timestamptz,
  insights_synced_at timestamptz,
  comments_checked_at timestamptz,
  held_checked_at timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX youtube_channels_ws_idx ON youtube_channels(workspace_id);

CREATE TABLE youtube_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES youtube_channels(id) ON DELETE CASCADE,
  format text NOT NULL DEFAULT 'auto',              -- short | video | auto (YouTube decides Shorts itself)
  media_urls text[] NOT NULL,                       -- [video]
  media_ids uuid[],
  thumbnail_url text,
  thumbnail_media_id uuid,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  category_id text NOT NULL DEFAULT '22',
  default_language text,
  privacy text NOT NULL DEFAULT 'public',           -- public | unlisted | private (scheduled posts always go public)
  made_for_kids boolean NOT NULL,
  is_ai_generated boolean NOT NULL DEFAULT false,   -- status.containsSyntheticMedia
  paid_promotion boolean NOT NULL DEFAULT false,    -- paidProductPlacementDetails.hasPaidProductPlacement
  embeddable boolean NOT NULL DEFAULT true,
  license text NOT NULL DEFAULT 'youtube',          -- youtube | creativeCommon
  public_stats boolean NOT NULL DEFAULT true,
  notify_subscribers boolean NOT NULL DEFAULT true,
  playlist_id text,
  scheduled_at timestamptz NOT NULL,                -- when it goes live (publishAt), or when it was posted
  status text NOT NULL DEFAULT 'scheduled',         -- scheduled | uploading | waiting | published | failed | cancelled
  source text NOT NULL DEFAULT 'manual',            -- manual | mcp
  video_id text,
  video_url text,
  upload_url text,                                  -- resumable upload session (kept so a retry continues)
  upload_bytes bigint,
  upload_total bigint,
  youtube_status jsonb,                             -- uploadStatus, privacyStatus, processing, rejection/failure reason
  thumbnail_status text,                            -- NULL | pending | set | failed
  thumbnail_error text,
  playlist_status text,                             -- NULL | pending | added | failed
  playlist_error text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  uploaded_at timestamptz,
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
CREATE INDEX youtube_posts_ws_time_idx ON youtube_posts(workspace_id, scheduled_at DESC);
CREATE INDEX youtube_posts_video_idx ON youtube_posts(video_id);

-- Own videos (public stats from the Data API + lifetime analytics from the Analytics API, 48-72h behind)
CREATE TABLE youtube_videos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid NOT NULL REFERENCES youtube_channels(id) ON DELETE CASCADE,
  video_id text NOT NULL,
  title text,
  description text,
  published_at timestamptz,
  publish_at timestamptz,                           -- scheduled time while private
  duration_s integer,
  content_type text,                                -- SHORTS | VIDEO_ON_DEMAND | LIVE_STREAM (Analytics) or guess by length
  privacy text,
  upload_status text,
  live text,                                        -- none | upcoming | live
  thumbnail_url text,
  tags text[],
  category_id text,
  views bigint,
  likes bigint,
  comments bigint,
  engaged_views bigint,
  watch_minutes numeric,
  avg_view_duration_s numeric,
  avg_view_percentage numeric,
  subscribers_gained integer,
  subscribers_lost integer,
  shares bigint,
  insights jsonb,                                   -- retention, traffic sources, countries, demographics, daily
  insights_at timestamptz,
  analytics_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_id, video_id)
);
CREATE INDEX youtube_videos_time_idx ON youtube_videos(channel_id, published_at DESC);

CREATE TABLE youtube_video_snapshots (
  id bigserial PRIMARY KEY,
  video_id uuid NOT NULL REFERENCES youtube_videos(id) ON DELETE CASCADE,
  taken_at timestamptz NOT NULL DEFAULT now(),
  views bigint,
  likes bigint,
  comments bigint
);
CREATE INDEX youtube_video_snapshots_idx ON youtube_video_snapshots(video_id, taken_at);

CREATE TABLE youtube_daily_metrics (
  channel_id uuid NOT NULL REFERENCES youtube_channels(id) ON DELETE CASCADE,
  date date NOT NULL,
  views bigint,
  engaged_views bigint,
  watch_minutes numeric,
  avg_view_duration_s numeric,
  avg_view_percentage numeric,
  subscribers_gained integer,
  subscribers_lost integer,
  likes bigint,
  dislikes bigint,
  comments bigint,
  shares bigint,
  playlist_adds bigint,
  by_type jsonb NOT NULL DEFAULT '{}'::jsonb,       -- views / watch minutes per content type (SHORTS, VIDEO_ON_DEMAND, LIVE_STREAM)
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, date)
);

CREATE TABLE youtube_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id uuid NOT NULL REFERENCES youtube_channels(id) ON DELETE CASCADE,
  comment_id text NOT NULL,
  video_id text,
  parent_id text,                                   -- top-level comment id for replies
  author_channel_id text,
  author_name text,
  author_image text,
  text text,
  likes integer,
  reply_count integer,
  moderation text NOT NULL DEFAULT 'published',     -- published | heldForReview | likelySpam | rejected
  owner boolean NOT NULL DEFAULT false,              -- written by the channel itself
  created_at timestamptz,
  seen_at timestamptz NOT NULL DEFAULT now(),
  handled boolean NOT NULL DEFAULT false,
  replied_at timestamptz,
  reply_text text,
  UNIQUE (channel_id, comment_id)
);
CREATE INDEX youtube_comments_recent_idx ON youtube_comments(channel_id, created_at DESC);

CREATE TABLE youtube_automations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id uuid REFERENCES youtube_channels(id) ON DELETE CASCADE,  -- NULL = every channel of the workspace
  name text NOT NULL,
  match_type text NOT NULL DEFAULT 'contains',        -- contains | exact | any
  keywords text[] NOT NULL DEFAULT '{}',
  video_ids text[] NOT NULL DEFAULT '{}',            -- empty = every video
  replies text[] NOT NULL DEFAULT '{}',              -- one picked at random; empty = no reply (moderation only)
  moderation text NOT NULL DEFAULT 'none',           -- none | hold | hide (reject) | hide_and_ban
  once_per_user boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  fired_count integer NOT NULL DEFAULT 0,
  last_fired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE youtube_automation_runs (
  id bigserial PRIMARY KEY,
  automation_id uuid NOT NULL REFERENCES youtube_automations(id) ON DELETE CASCADE,
  channel_id uuid NOT NULL REFERENCES youtube_channels(id) ON DELETE CASCADE,
  comment_id text NOT NULL,
  video_id text,
  author_channel_id text,
  author_name text,
  status text NOT NULL,                              -- pending | replied | moderated | failed | skipped
  reply_text text,
  reply_comment_id text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (automation_id, comment_id)
);
CREATE INDEX youtube_automation_runs_user_idx ON youtube_automation_runs(automation_id, author_channel_id);

-- Google API quota used by igauto per Pacific-time day (quota resets at midnight Pacific)
CREATE TABLE youtube_quota (
  day date NOT NULL,
  bucket text NOT NULL,                              -- shared | uploads | search
  units integer NOT NULL DEFAULT 0,
  calls integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bucket)
);
