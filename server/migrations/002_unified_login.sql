-- Accounts connected through Meta's Unified login (Facebook Login for Business) use graph.facebook.com.
ALTER TABLE ig_accounts ADD COLUMN IF NOT EXISTS api_host text NOT NULL DEFAULT 'instagram';
