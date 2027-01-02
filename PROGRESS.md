# igauto: progress and hand-off

Instagram DM and comment automation app for Aijaz, to run at https://igauto.aijaz.cloud on his Hostinger VPS.
Official Instagram API with Instagram Login only. Full feature list and setup: README.md.

## Status (2026-12-24, end of build session)
- [x] Plan
- [x] Backend (Fastify 5 + Postgres 16, Node 22, TypeScript) — auth, Meta app settings, multi-account OAuth, webhooks,
      flow engine, automations, inbox, contacts, broadcasts, publishing, analytics, outgoing webhooks, REST API, MCP at /mcp
- [x] Web app (React 19 + Vite + Tailwind v4 + React Flow canvas), built into dist/web and served by the server
- [x] Tests: `npm test` → 14/14 end-to-end tests pass (fake Instagram API in server/test/mock-graph.ts)
- [x] Headless UI test (jsdom, no real browser available in the build sandbox): all 16 pages render with no errors;
      created a comment→DM automation through the UI, it fired on a signed fake webhook (public reply + private DM),
      flow canvas opened and saved, inbox reply sent, pause bot works, API key created and MCP call worked.
      Scripts kept in e2e/ (seed.sh, simulate.mjs, smoke.mjs, interact.mjs).
- [x] Docker: runtime image + docker-compose (app + postgres) started and passed /healthz in the sandbox.
      Full `docker build` could not run npm inside the sandbox's containers (no registry access there); it should work on a normal VPS.
- [x] Deployed 2026-12-24: https://igauto.aijaz.cloud live (Docker project igauto in /docker/igauto; Caddy route added with graceful reload; repo github.com/aijazsiddique/igauto, public)
- [~] Real-browser test on the live site: health check, setup page (asks for setup code), privacy page OK; other sites on the VPS still up. Logged-in pages wait for Aijaz's owner account (never type his password).
- Update flow: push to main on GitHub, then Start/Restart Docker Manager project igauto-deployer.

## Deploy plan for the next session
1. Look at the VPS first: what already runs (docker ps, nginx/caddy/traefik on 80/443, n8n?). Do not stop or replace existing services; ask Aijaz before anything that changes them.
2. DNS: A record igauto.aijaz.cloud → VPS IP (aijaz.cloud DNS may be on Hostinger or Cloudflare; check).
3. Copy the project to /opt/igauto (whole folder except node_modules/dist), run `./deploy/deploy.sh` twice (first run writes .env with random secrets; set PUBLIC_URL=https://igauto.aijaz.cloud, pick a free APP_PORT).
4. Reverse proxy + HTTPS using whatever the server already uses (deploy/nginx-igauto.conf, deploy/Caddyfile.snippet or deploy/traefik-labels.yml).
5. Check https://igauto.aijaz.cloud/healthz → {"ok":true}, then browser-test.
6. Aijaz then: creates his owner account, adds the Instagram app ID/secret, pastes the URLs into his Meta app (README "Meta app setup"), connects his Instagram accounts.

## Important caveat to tell Aijaz
In Meta Development mode, webhooks only arrive for people with a role on the app, so automations will not fire for ordinary followers
until App Review (instagram_business_* permissions, Advanced Access) and Business Verification are done.

## Run locally
Postgres DB `igauto` (user/pass igauto) and `igauto_test` for tests. `npm install`, `npm run build`, `npm test`.
Dev: `npm run dev:server` + `npm run dev:web`.

## Competitor outlier tracker (2026-12-24, commit ea4e103)
- Live on https://igauto.aijaz.cloud (Competitors page, Settings > Competitors & Apify, 10 MCP tools). 30/30 tests pass.
- Test copy: https://igauto-test.aijaz.cloud (Docker project igauto-staging, own DB; config copied once from production).
  Update it: push to branch `competitors`, then Start Docker Manager project `igauto-staging-deployer`.
- Live check on the test copy (official API only): @natgeo, @money_lied, @salarysplit, @twomoves.money read through
  Business Discovery, 105 posts, 17 outliers, view_count supported.
- Apify path tested with a fake Apify server only; needs Aijaz's Apify token in Settings for a live run.

## Workspaces, AI providers, AI DM assistant, Reel scripts, sales, giveaways (2026-12-25)
- Aijaz's rule: everything goes to https://igauto-test.aijaz.cloud first; production only after he tests it and says go.
- Migrations 004 (workspaces; existing data moves into workspace "Main") and 005 (AI, scripts, sales, giveaways).
- Scoping: server/src/context.ts (AsyncLocalStorage). API sets it from the user / `X-Workspace` header; MCP from the API key.
- Tests: 49/49 (`npm test`), incl. server/test/features.test.ts with a fake AI server (server/test/mock-ai.ts).
- Real Chromium pass on a local copy (fake Instagram + fake AI): every new screen and the 18 old ones, phone layout, client login isolation. One bug found and fixed (client Settings rendered before account info loaded).
- Needs for a live test: Aijaz's AI key(s), a Stripe test-mode payment link + webhook secret, tester Instagram accounts.
- Dec 25 afternoon: Aijaz asked for Whop and Polar payment setup. Added (migration 006, Standard Webhooks verifier checked against the spec's test vector). 50/50 tests.
- 2026-12-26 07:42Z: Aijaz said go live. be59218 pushed to main (adds pre-deploy DB backup to remote-deploy.sh). igauto-deployer run: backup /docker/igauto/backups/predeploy-20261226T074206Z.dump (84K), migrations 004/005/006 applied, healthy, DEPLOY OK. Prod accounts + 3 automations intact in workspace Main (checked via Aijaz_MCP). Login page + healthz OK.

## A/B tests (2026-12-26)
- Migration 007 (ab_tests, ab_variants, ab_assignments, ab_links, ab_conversions). Service server/src/services/abtests.ts; hooks in automations.ts (version picked per person, public reply per version), flows.ts (randomizer steps with a running test, run context carries assignment ids), messaging.ts (link buttons rewritten to /go/<code>, reached marked), inbound.ts (replies), sales.ts (paid orders credited within 7 days).
- Public route GET /go/:code counts the tap (not HEAD, not link-preview robots) and forwards with 302. Tests that ended stop counting.
- Job abtests.tick every 10 minutes: notes the first winner, applies it when auto apply is on.
- UI: A/B tests page (list, create for automations and flow split steps, results, settings, use a version), badge and button on Automations, note in the automation editor and on the Randomizer step.
- Tests: server/test/abtests.test.ts (11). UI click-through in jsdom against a local copy with fake Instagram: all checks pass.

## Pinterest (2026-12-26)
- Migration 008 (pinterest_accounts, pinterest_boards, pinterest_pins, pinterest_trend_trackers, pinterest_trend_snapshots, pinterest_daily_metrics, pinterest_pin_stats; oauth_states.provider/env).
- Client server/src/pinterestApi.ts (API v5; env production = api.pinterest.com, sandbox = api-sandbox.pinterest.com). Services: pinterest.ts (accounts, OAuth, token refresh job, boards, Pin scheduler + publish job incl. video upload), pinterestTrends.ts (research, featured topics, daily trackers), pinterestAnalytics.ts (daily account metrics, per-Pin 30-day stats, board totals), pinterestAi.ts (Pin writer). Routes server/src/routes/pinterest.ts; OAuth in routes/public.ts; /privacy updated, /terms added.
- UI: Pinterest page (Pins, Calendar, Trend research, Keyword tracker, Analytics, Accounts & setup), Settings > Pinterest app, Pinterest card on Analytics.
- 15 MCP tools. Tests: server/test/pinterest.test.ts (11) with fake Pinterest server/test/mock-pinterest.ts; 72/72 total. jsdom click-through of every Pinterest screen against a local copy with fake Pinterest/AI: 60/60 checks.
- Live Pinterest calls not tested yet: need Aijaz's Pinterest app ID/secret on the test site. Array query parameters (interests, pin_ids) are sent repeated, as Pinterest's OpenAPI spec defines; check on first live trends call.

## AI label on scheduled posts (2026-12-26)
- Meta's Content Publishing API has `is_ai_generated` on POST /<IG_ID>/media (changelog Jun 22, 2026, all versions, Instagram Login and Facebook Login). Not allowed on carousel children; for carousels only the carousel container gets it. Docs don't say whether Stories accept it; igauto sends it and shows a clear error if Meta refuses.
- Migration 009 (scheduled_posts.is_ai_generated, ai_label_confirmed). After publishing, igauto reads `is_ai_generated` back from the media and stores it (badge "AI label ✓" or "AI label missing").
- UI: "AI label" switch in New post (off by default). MCP schedule_post takes `is_ai_generated`.
- Tests: 73/73 (new e2e test for image off, reel on, carousel parent only, story on, MCP). jsdom click-through of the New post switch against a local copy with fake Instagram: 7/7.

## Insights: every post and account metric (2026-12-28)
- Aijaz's ask: post-level metrics missing in MCP (skip rate, avg watch time, views per hour, audience, share/like rate, follows per reel, view sources), then "all post and account metrics, in frontend and MCP".
- Migration 010 (tracked_media, media_insight_snapshots, ig_accounts.post_tracking/media_checked_at). Services postInsights.ts (new), insights.ts (account + audience).
- UI: Post insights page (/post-insights), Analytics > Instagram Account / Audience. MCP: get_media_insights (expanded), list_post_insights, get_post_timeline, set_post_tracking, get_account_insights (expanded), get_audience_insights.
- Live check on the test copy (read-only, @moneydatesclub and @aijaz3277, Unified login): reels give avg watch time (ms), total watch time, skip rate (%), reposts, total_*;
  reels refuse follows/profile_visits/profile_activity; feed posts give them. facebook_views/crossposted_views answer "Fatal" when not shared to Facebook.
  Both accounts are under 100 followers, so follower_count, follows_and_unfollows, demographics and online followers are empty for now.
- Tests 81/81 + jsdom click-through of the new screens (29/29).

## Posting media: MCP upload, upload links, Google Drive / Dropbox import (2026-12-28)
- Aijaz: media can't be posted through MCP without a public link, and Google Drive links fail. Cause: a Drive share link
  opens Drive's web page (HTML), not the file, so Instagram's download fails.
- Migration 011 (media_files status/source/probe/warnings/auto_delete; media_upload_sessions; scheduled_posts.media_ids).
  Services mediaPrep.ts (share links, safe download with redirects checked, sniffing, ffprobe, ffmpeg fixes, Instagram rules
  per post type) and postMedia.ts (base64 + chunked upload, upload links, import job, prepare job, post media resolution,
  cleanup job). Route PUT/POST/GET /upload/:token. Dockerfile installs ffmpeg.
- MCP: upload_media, create_upload_link, import_media_from_url, get_uploaded_media, list_uploaded_media,
  delete_uploaded_media; schedule_post takes media_ids and Drive/Dropbox links. /mcp body limit 16 MB.
- Tests: server/test/media.test.ts (12) with ffmpeg-made fixtures and a local file server.

## TikTok (2027-01-01)
- Aijaz's ask: TikTok in igauto like Instagram: competitor outliers, scheduled posts, flows, DMs, analytics, app + MCP.
- Official route: TikTok API for Business, Accounts API (business-api.tiktok.com/open_api/v1.3). Client server/src/tiktokApi.ts (envelope code 0, Access-Token header, big-int-safe JSON). Migration 013 (tiktok_accounts, tiktok_posts, tiktok_videos, tiktok_video_snapshots, tiktok_daily_metrics, tiktok_comments, tiktok_automations, tiktok_automation_runs, competitor_niches.platform).
- Services: tiktok.ts (OAuth with the portal's authorization URL + state, 1-day tokens refreshed every 30 min, profile/audience, publish settings, media URL property verification, webhook registration), tiktokPosts.ts (video/photo scheduler, status polling + post webhooks, first comment), tiktokInsights.ts (daily metrics, video list with insights, snapshots), tiktokComments.ts (inbox, reply/hide/like/delete, auto-replies, comment.update webhook, 10-minute polling backup), tiktokWebhooks.ts. TikTok competitor niches in competitors.ts (Apify only).
- DMs not built: Business Messaging API needs TikTok's data security review + Advanced Access / verified business account; user must message first; comment-to-message only US/VN/ID/TH.
- UI: TikTok page (Posts + composer following TikTok's posting UX, Analytics, Comments, Auto-replies, Accounts & setup), Settings > TikTok app, TikTok platform on Competitors, TikTok actor in Apify settings.
- 17 MCP tools. Tests: server/test/tiktok.test.ts (11) with fake TikTok server/test/mock-tiktok.ts; 111/111 total. jsdom click-through of the TikTok screens against a local copy with the fake TikTok: 32/32.
- Not tested against real TikTok yet: needs Aijaz's approved TikTok developer app. Check on first live use: exact paths of comment create/like/hide/delete, publish response field (share_id), comment_id numeric/string.

## YouTube (2027-01-02)
- Aijaz's ask: YouTube in igauto like Instagram and TikTok (scheduling, competitor outliers, analytics, flows/comments), tested together with TikTok on igauto-test.
- Official APIs: YouTube Data API v3 (uploads, videos, playlists, comments, public channel data), YouTube Analytics API v2, Google OAuth (Web application client, Personal audience recommended). Client server/src/youtubeApi.ts (quota accounting per Pacific day and bucket).
- Migration 014 (youtube_channels, youtube_posts, youtube_videos, youtube_video_snapshots, youtube_daily_metrics, youtube_comments, youtube_automations, youtube_automation_runs, youtube_quota).
- Services: youtube.ts (OAuth, 1h tokens refreshed, channel sync, playlists, categories, quota summary + daily budget), youtubePosts.ts (chunked resumable upload with resume, publishAt scheduling, thumbnail, playlist, processing check, went-live check, first comment, update/cancel on YouTube), youtubeInsights.ts (videos, channel daily metrics by content type, lifetime per-video analytics, audience, per-video retention/traffic/countries/demographics, snapshots), youtubeComments.ts (inbox + held comments, reply, moderation, keyword rules with reply and/or moderation, 10-minute polling). YouTube competitor niches in competitors.ts (official API; search.list discovery; Shorts and videos scored against their own median).
- 24 MCP tools. Tests: server/test/youtube.test.ts (13) with fake Google/YouTube server/test/mock-youtube.ts. jsdom click-through of the YouTube screens against a local copy with the fake YouTube: 32/32.
- Fixed on the way: zod v4 `.partial()` keeps `.default()` values, so updating a TikTok post or TikTok auto-reply reset fields to defaults. util/patch.ts `onlyGiven`; regression check in tiktok.test.ts.
- Not tested against real YouTube yet: needs Aijaz's Google OAuth client on the test site. Check on first live use: `paidProductPlacementDetails` part on insert (falls back without it), thumbnail impression metric names (skipped when refused), Brand Account channels with a Personal-audience client.
