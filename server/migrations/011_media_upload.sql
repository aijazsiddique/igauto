-- Media uploaded or imported for posting (MCP upload, upload links, Google Drive / Dropbox / any URL).
ALTER TABLE media_files
  ADD COLUMN status text NOT NULL DEFAULT 'ready',      -- downloading | processing | ready | error
  ADD COLUMN source text NOT NULL DEFAULT 'ui',         -- ui | mcp | link | url
  ADD COLUMN source_url text,
  ADD COLUMN auto_delete boolean NOT NULL DEFAULT false,
  ADD COLUMN probe jsonb,
  ADD COLUMN warnings text[] NOT NULL DEFAULT '{}',
  ADD COLUMN error text,
  ADD COLUMN ready_at timestamptz,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX media_files_cleanup_idx ON media_files (created_at) WHERE auto_delete;

-- Upload links (PUT raw bytes) and chunked base64 uploads through MCP
CREATE TABLE media_upload_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind text NOT NULL,                     -- link | chunks
  token_hash text UNIQUE,                 -- link uploads only (sha256 of the token in the URL)
  filename text NOT NULL,
  mime text,
  keep boolean NOT NULL DEFAULT false,
  bytes integer NOT NULL DEFAULT 0,
  media_id uuid REFERENCES media_files(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

-- Which uploaded media a post uses (NULL entries = external URL)
ALTER TABLE scheduled_posts ADD COLUMN media_ids uuid[];
