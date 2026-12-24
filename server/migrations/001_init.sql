-- igauto initial schema

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'owner',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id text PRIMARY KEY,               -- sha256 of the cookie token
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ig_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ig_id text NOT NULL UNIQUE,          -- Instagram professional account id (used in webhooks)
  app_scoped_id text,                  -- id returned by /me
  username text NOT NULL,
  name text,
  profile_picture_url text,
  followers_count integer,
  media_count integer,
  account_type text,
  access_token_enc text NOT NULL,
  token_expires_at timestamptz,
  scopes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active', -- active | token_expired | error | disconnected
  status_message text,
  webhook_subscribed boolean NOT NULL DEFAULT false,
  automation_enabled boolean NOT NULL DEFAULT true,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  igsid text NOT NULL,
  username text,
  name text,
  profile_pic text,
  follower_count integer,
  is_follower boolean,
  is_following boolean,
  subscribed boolean NOT NULL DEFAULT true,
  automation_paused_until timestamptz,
  last_inbound_at timestamptz,
  last_outbound_at timestamptz,
  last_interaction_at timestamptz,
  first_source text,
  custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes text NOT NULL DEFAULT '',
  unread_count integer NOT NULL DEFAULT 0,
  last_message_preview text,
  profile_fetched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, igsid)
);
CREATE INDEX contacts_account_last_idx ON contacts(account_id, last_interaction_at DESC NULLS LAST);
CREATE INDEX contacts_username_idx ON contacts(lower(username));

CREATE TABLE tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  color text NOT NULL DEFAULT '#6366f1',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contact_tags (
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  tag_id uuid NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, tag_id)
);
CREATE INDEX contact_tags_tag_idx ON contact_tags(tag_id);

CREATE TABLE custom_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE,
  name text NOT NULL,
  type text NOT NULL DEFAULT 'text', -- text | number | email | phone | date | boolean
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  direction text NOT NULL,            -- in | out
  mid text,
  text text,
  attachments jsonb,
  payload jsonb,                      -- raw extra info (quick reply payload, postback, template)
  kind text NOT NULL DEFAULT 'text',  -- text | media | story_mention | story_reply | postback | quick_reply | template | reaction | comment_reply
  source text NOT NULL DEFAULT 'user',-- user | automation | inbox | api | mcp | broadcast | instagram_app
  status text NOT NULL DEFAULT 'sent',-- sent | failed | received
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_contact_idx ON messages(contact_id, created_at DESC);
CREATE UNIQUE INDEX messages_mid_uniq ON messages(account_id, mid) WHERE mid IS NOT NULL;

CREATE TABLE flows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid REFERENCES ig_accounts(id) ON DELETE CASCADE, -- null = usable by all accounts
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  graph jsonb NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb,
  start_node_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE automations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid REFERENCES ig_accounts(id) ON DELETE CASCADE, -- null = all accounts
  name text NOT NULL,
  trigger_type text NOT NULL,          -- comment | dm_keyword | story_reply | story_mention | default_reply | welcome | ref_url | ice_breaker | live_comment
  active boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 0,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  flow_id uuid REFERENCES flows(id) ON DELETE SET NULL,
  triggered_count integer NOT NULL DEFAULT 0,
  last_triggered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX automations_lookup_idx ON automations(trigger_type, active);

CREATE TABLE flow_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  flow_id uuid NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  automation_id uuid REFERENCES automations(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'running', -- running | waiting_input | waiting_click | waiting_delay | done | failed | cancelled
  current_node_id text,
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flow_runs_contact_idx ON flow_runs(contact_id, status);

CREATE TABLE processed_comments (
  comment_id text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  automation_id uuid REFERENCES automations(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE comments (
  id text PRIMARY KEY,                 -- IG comment id
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  media_id text,
  parent_id text,
  from_id text,
  from_username text,
  text text,
  hidden boolean NOT NULL DEFAULT false,
  replied boolean NOT NULL DEFAULT false,
  dm_sent boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX comments_account_idx ON comments(account_id, created_at DESC);

CREATE TABLE broadcasts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  name text NOT NULL,
  flow_id uuid REFERENCES flows(id) ON DELETE SET NULL,
  message jsonb,                        -- inline message when no flow
  segment jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'draft', -- draft | scheduled | sending | sent | cancelled | failed
  scheduled_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  total_count integer NOT NULL DEFAULT 0,
  sent_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  skipped_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scheduled_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  post_type text NOT NULL,             -- image | carousel | reel | story_image | story_video
  media_urls text[] NOT NULL,
  caption text NOT NULL DEFAULT '',
  share_to_feed boolean NOT NULL DEFAULT true,
  scheduled_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled', -- scheduled | publishing | published | failed | cancelled
  container_id text,
  ig_media_id text,
  permalink text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE jobs (
  id bigserial PRIMARY KEY,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending', -- pending | running | done | failed
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  last_error text,
  locked_at timestamptz,
  dedupe_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX jobs_pending_idx ON jobs(run_at) WHERE status = 'pending';
CREATE UNIQUE INDEX jobs_dedupe_idx ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending','running');

CREATE TABLE webhook_events (
  id bigserial PRIMARY KEY,
  object text,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'received', -- received | processed | failed | ignored
  error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX webhook_events_received_idx ON webhook_events(received_at DESC);

CREATE TABLE outgoing_webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  url text NOT NULL,
  secret text NOT NULL,
  events text[] NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  last_status integer,
  last_error text,
  last_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  id bigserial PRIMARY KEY,
  account_id uuid REFERENCES ig_accounts(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES contacts(id) ON DELETE SET NULL,
  automation_id uuid REFERENCES automations(id) ON DELETE SET NULL,
  flow_id uuid REFERENCES flows(id) ON DELETE SET NULL,
  type text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_type_time_idx ON events(type, created_at DESC);
CREATE INDEX events_account_time_idx ON events(account_id, created_at DESC);

CREATE TABLE media_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  filename text NOT NULL,
  stored_name text NOT NULL,
  mime text NOT NULL,
  size integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_states (
  state text PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
