-- A/B tests: try versions of a DM, comment reply or flow branch and see which gets more clicks, replies and sales.

CREATE TABLE ab_tests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL,                       -- automation | flow_split
  automation_id uuid REFERENCES automations(id) ON DELETE CASCADE,
  flow_id uuid REFERENCES flows(id) ON DELETE CASCADE,
  node_id text,                             -- randomizer step of the flow (flow_split)
  status text NOT NULL DEFAULT 'running',   -- running | paused | completed
  goal text NOT NULL DEFAULT 'clicks',      -- clicks | replies | sales | revenue
  min_sends integer NOT NULL DEFAULT 100,   -- people each version must reach before a winner is called
  confidence numeric NOT NULL DEFAULT 0.95,
  auto_apply boolean NOT NULL DEFAULT false,
  winner_variant_id uuid,                   -- set when a version is applied (or the test ends with one)
  winner_found_at timestamptz,              -- first time a version passed the confidence bar
  end_reason text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'automation' AND automation_id IS NOT NULL) OR (kind = 'flow_split' AND flow_id IS NOT NULL AND node_id IS NOT NULL))
);
CREATE INDEX ab_tests_ws_idx ON ab_tests(workspace_id, created_at DESC);
-- one open test per automation and per split step
CREATE UNIQUE INDEX ab_tests_open_automation_idx ON ab_tests(automation_id) WHERE status <> 'completed' AND automation_id IS NOT NULL;
CREATE UNIQUE INDEX ab_tests_open_split_idx ON ab_tests(flow_id, node_id) WHERE status <> 'completed' AND kind = 'flow_split';

CREATE TABLE ab_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  test_id uuid NOT NULL REFERENCES ab_tests(id) ON DELETE CASCADE,
  key text NOT NULL,                        -- A, B, C, D
  name text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0,
  weight integer NOT NULL DEFAULT 50,       -- share of new people (automation tests)
  message jsonb,                            -- DM to send instead of the automation's own (null = same as the automation)
  flow_id uuid REFERENCES flows(id) ON DELETE SET NULL, -- flow to start instead of the automation's own
  public_replies text[],                    -- public comment replies instead of the automation's own
  branch_id text,                           -- randomizer branch (flow_split)
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (test_id, key)
);

CREATE TABLE ab_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  test_id uuid NOT NULL REFERENCES ab_tests(id) ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES ab_variants(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  account_id uuid REFERENCES ig_accounts(id) ON DELETE SET NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,                      -- first message of this version that reached them
  last_sent_at timestamptz,
  replied_at timestamptz,                   -- first DM or button tap within 24 hours after a message of this version
  UNIQUE (test_id, contact_id)
);
CREATE INDEX ab_assignments_variant_idx ON ab_assignments(variant_id);
CREATE INDEX ab_assignments_contact_idx ON ab_assignments(contact_id, last_sent_at DESC);

-- Link buttons in test messages point at /go/<code>, which counts the tap and forwards to the real address
CREATE TABLE ab_links (
  code text PRIMARY KEY,
  assignment_ids uuid[] NOT NULL,
  url text NOT NULL,
  clicks integer NOT NULL DEFAULT 0,
  first_clicked_at timestamptz,
  last_clicked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ab_links_assignments_idx ON ab_links USING gin (assignment_ids);

-- Paid orders credited to the version a buyer saw in the 7 days before paying
CREATE TABLE ab_conversions (
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  assignment_id uuid NOT NULL REFERENCES ab_assignments(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, assignment_id)
);
CREATE INDEX ab_conversions_assignment_idx ON ab_conversions(assignment_id);
