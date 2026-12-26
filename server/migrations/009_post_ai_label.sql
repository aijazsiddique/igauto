-- Instagram "AI info" label on scheduled posts (Content Publishing API parameter is_ai_generated)
ALTER TABLE scheduled_posts ADD COLUMN IF NOT EXISTS is_ai_generated boolean NOT NULL DEFAULT false;
-- What Instagram reports back for the published media (null = not checked or not available)
ALTER TABLE scheduled_posts ADD COLUMN IF NOT EXISTS ai_label_confirmed boolean;
