-- Client workspaces: every Instagram account, flow, automation, tag, field, webhook, API key, upload and
-- competitor niche belongs to one workspace. Existing data moves into the "Main" workspace.

CREATE TABLE workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  is_main boolean NOT NULL DEFAULT false,
  allow_apify boolean NOT NULL DEFAULT false,      -- may use the Apify account from Settings (costs the owner money)
  notes text NOT NULL DEFAULT '',
  payment_token text UNIQUE,                       -- secret part of the payment webhook URL (set by the app)
  stripe_secret_enc text,                          -- Stripe webhook signing secret (whsec_...), encrypted
  lemonsqueezy_secret_enc text,                    -- Lemon Squeezy webhook signing secret, encrypted
  generic_secret_enc text,                         -- HMAC secret for the generic payment webhook (set by the app), encrypted
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX workspaces_one_main ON workspaces (is_main) WHERE is_main;
INSERT INTO workspaces (name, is_main, allow_apify) VALUES ('Main', true, true);

-- Users without a workspace are agency users (owner / member) and can open every workspace.
-- Users with a workspace are client users and only see that workspace.
ALTER TABLE users ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
CREATE INDEX users_workspace_idx ON users (workspace_id);

ALTER TABLE ig_accounts ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE ig_accounts ADD COLUMN brand_notes text NOT NULL DEFAULT '';
ALTER TABLE tags ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE custom_fields ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE flows ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE automations ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE outgoing_webhooks ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE api_keys ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE media_files ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE competitor_niches ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;
ALTER TABLE oauth_states ADD COLUMN workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE;

UPDATE ig_accounts SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE tags SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE custom_fields SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE flows SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE automations SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE outgoing_webhooks SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE api_keys SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE media_files SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
UPDATE competitor_niches SET workspace_id = (SELECT id FROM workspaces WHERE is_main);
DELETE FROM oauth_states;

ALTER TABLE ig_accounts ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE tags ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE custom_fields ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE flows ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE automations ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE outgoing_webhooks ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE api_keys ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE media_files ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE competitor_niches ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE oauth_states ALTER COLUMN workspace_id SET NOT NULL;

-- Tag names and field keys are unique per workspace instead of globally
ALTER TABLE tags DROP CONSTRAINT tags_name_key;
CREATE UNIQUE INDEX tags_workspace_name ON tags (workspace_id, name);
ALTER TABLE custom_fields DROP CONSTRAINT custom_fields_key_key;
CREATE UNIQUE INDEX custom_fields_workspace_key ON custom_fields (workspace_id, key);

CREATE INDEX ig_accounts_workspace_idx ON ig_accounts (workspace_id);
CREATE INDEX flows_workspace_idx ON flows (workspace_id);
CREATE INDEX automations_workspace_idx ON automations (workspace_id);
CREATE INDEX competitor_niches_workspace_idx ON competitor_niches (workspace_id);
