-- First comment: igauto comments on a scheduled post right after it publishes.
-- Instagram's API has no way to pin a comment, so pinning stays a step in the Instagram app.
ALTER TABLE scheduled_posts
  ADD COLUMN first_comment text,
  ADD COLUMN first_comment_status text,          -- NULL (none) | pending | posted | failed
  ADD COLUMN first_comment_id text,
  ADD COLUMN first_comment_error text,
  ADD COLUMN first_comment_at timestamptz,
  ADD COLUMN first_comment_attempts integer NOT NULL DEFAULT 0;
