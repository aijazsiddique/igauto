-- AI providers, AI DM agent, Reel scripts from outlier posts, product sales in DMs, giveaways.

CREATE TABLE ai_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL,                 -- openai | openrouter | anthropic | openai_compatible | anthropic_compatible
  base_url text NOT NULL,
  api_key_enc text,                   -- encrypted; null for keyless local servers
  default_model text NOT NULL DEFAULT '',
  is_default boolean NOT NULL DEFAULT false,
  last_test_at timestamptz,
  last_test_ok boolean,
  last_test_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_providers_workspace_idx ON ai_providers (workspace_id);
CREATE UNIQUE INDEX ai_providers_one_default ON ai_providers (workspace_id) WHERE is_default;

CREATE TABLE ai_usage (
  id bigserial PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  purpose text NOT NULL,              -- dm_reply | dm_test | script | test
  model text,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  ok boolean NOT NULL DEFAULT true,
  error text,
  ms integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_usage_workspace_time ON ai_usage (workspace_id, created_at DESC);

CREATE TABLE ai_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid REFERENCES ig_accounts(id) ON DELETE CASCADE,  -- null = every account of the workspace
  name text NOT NULL DEFAULT 'AI assistant',
  active boolean NOT NULL DEFAULT false,
  provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  model text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',   -- tone and rules
  knowledge text NOT NULL DEFAULT '',      -- FAQ, product notes, prices, links
  handoff_keywords text[] NOT NULL DEFAULT '{human,agent,real person}',
  handoff_message text NOT NULL DEFAULT '',
  handoff_tag text NOT NULL DEFAULT 'needs-human',
  pause_minutes integer NOT NULL DEFAULT 720,     -- automations (and the AI) pause for this person after a hand-off
  max_replies_per_day integer NOT NULL DEFAULT 20, -- per person
  reply_delay_seconds integer NOT NULL DEFAULT 6,  -- wait for more messages before answering
  history_messages integer NOT NULL DEFAULT 12,
  max_tokens integer NOT NULL DEFAULT 800,
  temperature numeric,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ai_agents_workspace_account ON ai_agents (workspace_id, account_id) NULLS NOT DISTINCT;

CREATE TABLE content_ideas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid REFERENCES ig_accounts(id) ON DELETE SET NULL,          -- the user's own account the script is for
  competitor_post_id uuid REFERENCES competitor_posts(id) ON DELETE SET NULL,
  source_username text,
  source_permalink text,
  source_caption text,
  source_metric text,
  source_score numeric,
  status text NOT NULL DEFAULT 'generating', -- generating | ready | planned | posted | archived | failed
  title text NOT NULL DEFAULT '',
  hooks jsonb NOT NULL DEFAULT '[]'::jsonb,
  script jsonb NOT NULL DEFAULT '{}'::jsonb,  -- { beats: [ { time, visual, on_screen_text, voiceover } ], length_seconds }
  caption text NOT NULL DEFAULT '',
  hashtags text[] NOT NULL DEFAULT '{}',
  cta text NOT NULL DEFAULT '',
  why_it_worked text NOT NULL DEFAULT '',
  user_notes text NOT NULL DEFAULT '',
  provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  model text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX content_ideas_workspace_idx ON content_ideas (workspace_id, created_at DESC);

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  price_text text NOT NULL DEFAULT '',
  checkout_url text NOT NULL,
  delivery_url text NOT NULL DEFAULT '',
  delivery_message text NOT NULL DEFAULT '',
  buyer_tag text NOT NULL DEFAULT 'buyer',
  paid_flow_id uuid REFERENCES flows(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_workspace_idx ON products (workspace_id);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  product_id uuid REFERENCES products(id) ON DELETE SET NULL,
  account_id uuid REFERENCES ig_accounts(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES contacts(id) ON DELETE SET NULL,
  ref text NOT NULL UNIQUE,              -- passed to the checkout page so the payment can be matched
  email text,
  status text NOT NULL DEFAULT 'pending', -- pending | paid | refunded | cancelled
  amount numeric,
  currency text,
  provider text,                          -- stripe | lemonsqueezy | gumroad | generic | manual
  provider_order_id text,
  paid_at timestamptz,
  delivery_status text,                   -- sent | outside_window | failed | skipped
  delivery_error text,
  delivered_at timestamptz,
  raw jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_workspace_idx ON orders (workspace_id, created_at DESC);
CREATE INDEX orders_email_idx ON orders (workspace_id, lower(email));
CREATE UNIQUE INDEX orders_provider_order ON orders (workspace_id, provider, provider_order_id) WHERE provider_order_id IS NOT NULL;

CREATE TABLE giveaways (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES ig_accounts(id) ON DELETE CASCADE,
  title text NOT NULL,
  media_id text NOT NULL,
  media_permalink text,
  media_caption text,
  rules jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'draft',   -- draft | drawing | drawn | failed
  comments_read integer NOT NULL DEFAULT 0,
  entrants_count integer NOT NULL DEFAULT 0,
  eligible_count integer NOT NULL DEFAULT 0,
  winners jsonb NOT NULL DEFAULT '[]'::jsonb,
  backups jsonb NOT NULL DEFAULT '[]'::jsonb,
  entrants_hash text,                     -- sha256 of the eligible list, for proof
  message text,
  drawn_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX giveaways_workspace_idx ON giveaways (workspace_id, created_at DESC);

CREATE TABLE giveaway_entries (
  giveaway_id uuid NOT NULL REFERENCES giveaways(id) ON DELETE CASCADE,
  comment_id text NOT NULL,
  user_id text,
  username text,
  text text,
  commented_at timestamptz,
  eligible boolean NOT NULL,
  reason text,
  PRIMARY KEY (giveaway_id, comment_id)
);
