-- Webhook signing secrets for Whop and Polar payments (Standard Webhooks), encrypted by the app.
ALTER TABLE workspaces ADD COLUMN whop_secret_enc text;
ALTER TABLE workspaces ADD COLUMN polar_secret_enc text;
