# igauto

Self-hosted Instagram DM and comment automation (ManyChat-style) with a REST API and an MCP server for AI agents.
It uses only Meta's official **Instagram API with Instagram Login** (graph.instagram.com) and webhooks, so connected accounts are not put at risk by unofficial access.

## Features

- **Owner login** with first-run setup, team members, password change, sessions in Postgres.
- **Meta app settings in the UI**: Instagram app ID and secret (encrypted at rest with AES-256-GCM), webhook verify token, all callback URLs to paste into Meta.
- **Multiple Instagram accounts** via Instagram Business Login. Long-lived tokens refresh automatically; token errors flag the account.
- **Automations (triggers)**: comment keyword on any/specific post (public reply variations + private reply DM), live comments, DM keywords (contains / exact / starts with / any), story replies, story mentions, welcome message, default reply with cooldown, ig.me `?ref=` links, ice breakers (synced to Instagram, max 4). Options: once per person, cooldown, priority, add tags.
- **Flow builder** (canvas): messages with text, media, link and next-step buttons, quick replies, card carousels; questions that save answers to custom fields with validation; conditions (tags, fields, follows you, 24h window); actions (tags, fields, subscribe, pause bot, notify); delays; randomizer (A/B); webhook/AI step that can send replies and set fields; go to flow. Variables like `{{first_name|friend}}`, `{{field.email}}`. Click stats per button.
- **Comment → DM pattern done right**: one private reply with a button; the tap opens the 24h window and the flow continues. Optional follow gate (checks `is_user_follow_business` live).
- **Inbox / live chat**: conversations, send text and media, 24h window indicator, HUMAN_AGENT tag (7 days, needs Meta approval), pause/resume bot per person, tags, fields, notes, start a flow.
- **Contacts**: search, tag filter, bulk tag, CSV export, profile (name, username, follower count, follows you).
- **Broadcasts**: message or flow to a tag segment, now or scheduled, rate limited, and only to people inside the 24h window (Instagram rule); others are counted as skipped.
- **Publishing**: photo, carousel (2–10, photo/video), reel, story; schedule or publish now; uploads served publicly for Instagram to fetch; publishing quota shown; **AI label** switch adds Instagram's "AI info" label (Content Publishing API `is_ai_generated`, set on the post or carousel container, never on carousel items) and reads it back after publishing. **First comment**: set a comment when you schedule a photo, carousel or reel (New post, or `first_comment` in the MCP `schedule_post`; `set_first_comment` adds or changes it later); igauto comments on the post right after it goes live, retries for a few minutes if Instagram refuses, never posts it twice, and shows posted / failed on the post (events `post.first_comment_posted` and `post.first_comment_failed`). Instagram's API has no way to pin a comment, so pinning stays a tap in the Instagram app.
- **Comments**: live feed from webhooks, browse by post, reply, hide/unhide, delete.
- **Analytics**: messages, comments, triggers, clicks, new contacts per day, top automations, plus Instagram account insights (reach, views, profile views, interactions, follower growth).
- **Outgoing webhooks** (n8n, Make, Zapier…) for message/comment/contact/flow/post events, HMAC-signed.
- **REST API** `/api/v1` and **MCP server** `/mcp` (Streamable HTTP, stateless) with per-key bearer auth. 97 MCP tools: accounts, insights, media, comments, inbox, contacts, tags, fields, flows, automations, broadcasts, publishing, analytics, competitor tracker, AI assistant, Reel scripts, sales, giveaways, A/B tests, Pinterest, TikTok, YouTube, plus `get_flow_guide` documentation.
- **Competitor outlier tracker** (Competitors page): pick a niche and how many competitor pages to track. igauto finds pages (Apify) or uses usernames you add, reads their latest posts on the days and hour you choose, and flags outlier posts: views (Reels/videos) or likes + comments at least N times (default 3) that page's median. Every post is saved with caption, hashtags, mentions, counts, permalink and media links.
- **Client workspaces** (Settings → Workspaces): each client gets their own Instagram accounts, contacts, automations, flows, AI assistant, products, payment secrets and API keys. Client logins see only their workspace; the owner switches between workspaces in the sidebar. Apify use can be allowed per workspace. The Meta app is shared.
- **AI providers** (Settings → AI providers): OpenAI, OpenRouter, Anthropic (Claude), and any OpenAI-compatible or Anthropic-compatible API with your own base URL. Keys are encrypted; you pick the model per provider (model list loaded from the provider). A Test button checks the key and model. Usage is counted per provider.
- **AI DM assistant** (AI assistant page): answers DMs from your instructions and product/FAQ notes, one assistant per account or one for all. Hands the chat to a human on request words, when it doesn't know, or after a daily reply cap: sends a hand-off message, tags the person (default `needs-human`) and pauses itself for that person. Replies only inside the 24h window, never while a flow is waiting for an answer, and after a short delay so several messages get one answer. Test chat on the page sends nothing.
- **Reel scripts** (Reel scripts page, or "Write Reel script" on any competitor post): AI turns an outlier post into hooks, a timed beat-by-beat Reel script, caption, hashtags and call to action for your account, using the account's brand notes. Edit, rewrite, and track status (ready, planned, posted, archived).
- **Sales in DMs** (Sales page): products with a checkout link and download link. A sales automation (comment or DM keyword → ask email → send a personal checkout link) or a **Checkout** step in any flow. When the payment provider's webhook says paid, igauto marks the order paid, tags the buyer, saves their email and sends the download (or starts a flow). Webhooks: Stripe (signed), Lemon Squeezy (signed), Whop and Polar (Standard Webhooks signatures), Gumroad (secret URL), or any provider with an HMAC header. Orders list with mark paid, resend and cancel.
- **Giveaway picker** (Giveaways page): reads all comments on a post, applies rules (minimum mentions, keyword, one entry per person, exclude your own accounts, exclude listed users, must follow when Instagram shows it), draws winners and backups with a secure shuffle, saves a SHA-256 proof of the eligible list, CSV export, and optional winner message (public reply and/or private reply within 7 days).
- **A/B tests** (A/B tests page, or the flask button on an automation): try 2 to 4 versions of an automation's DM (a different message or a different flow) and, for comment automations, its public reply; or test the branches of a Randomizer step in a flow. New people are split by the shares you set and keep the version they first got. Per version igauto counts people reached, link clicks (link buttons and cards go through a short `/go/…` link that counts the tap; link-preview robots don't count), replies (a DM or button tap within 24 hours), buyers and revenue (orders paid within 7 days, refunds excluded). You pick what decides the winner (clicks, replies, sales or revenue per person), how many people each version needs (default 100) and how sure the result must be (90, 95 or 99%, two-proportion z-test; Welch test for revenue). Use any version for everyone with one click, or let igauto switch to the winner by itself and end the test. Events `ab_test.winner_found` and `ab_test.completed` go to outgoing webhooks.
- **Pinterest** (Pinterest page, official Pinterest API v5 with OAuth): connect Pinterest accounts per workspace; **Pin scheduler** for image, carousel (2 to 5) and video Pins with title, description, link, alt text, board (or a new board), Pinterest's AI labels and target keywords, published now or at a set time, with a month **calendar**; **trend research** with Pinterest's trends API (up to 50 keywords by region, interest, age and gender, week/month/year growth and a weekly series for the past year) and Pinterest's featured topics; **keyword tracker** that saves a trends query every day and shows new, climbing, dropped and fastest-growing keywords with rank history; **AI Pin writer** that turns a keyword, a Reel script or a topic into Pin titles, descriptions, alt text and board picks with your AI provider (it uses tracked trend numbers and the account notes); **Pinterest analytics** (impressions, saves, Pin clicks, outbound clicks per day, kept beyond Pinterest's 90 days; top Pins; board totals summed from their Pins) also shown on the Analytics page. Sandbox mode for apps on Trial access.
- **YouTube** (YouTube page, official YouTube Data API v3 + YouTube Analytics API with Google OAuth): connect channels per workspace; **upload and schedule** videos and Shorts (resumable upload in chunks that continues after a network break; a scheduled video is uploaded right away as private and YouTube makes it public at the time, like YouTube Studio), title, description, tags, category, made-for-kids, altered/synthetic content label, paid promotion, custom thumbnail, playlist, notify subscribers, **first comment** when the video goes live (no pin API); **analytics** per day and per video (views, engaged views, watch time, average view duration and %, subscribers gained/lost, likes, comments, shares, Shorts vs videos vs live, traffic sources, countries, age and gender, audience retention curve, views-over-time snapshots); **comments** inbox incl. held-for-review, reply, approve / hold / hide / hide and ban the user; **comment rules** (keyword -> public reply and/or moderation, once per person); **YouTube competitor niches** read with the official API (no Apify), Shorts and long videos scored against their own median; Google quota tracked per Pacific day with a daily budget for automatic work. YouTube has no DMs in its API.
- Logs of incoming webhooks and background jobs, daily cleanup, Postgres-backed job queue with retries.

## Instagram rules the app follows

- You can DM a person only within **24 hours** of their last message to you (7 days with the HUMAN_AGENT tag for real human replies, if Meta approves that feature).
- A comment allows **one private reply**, within 7 days. Further messages need the person to reply or tap a button.
- Quick replies: max 13, 20 characters, text only. Button template: max 3 buttons. Ice breakers: max 4.
- Broadcasts can only reach people inside the 24h window. Promotional mass messaging outside it is not allowed.

## Meta app setup

1. developers.facebook.com → My Apps → Create app → use case **Manage messaging & content on Instagram** (older flow: type Business, then add the **Instagram** product).
2. Open the use case → **API setup with Instagram business login**. Copy the **Instagram app ID** and **Instagram app secret** from that page into igauto → Settings → Meta app. Do not use the Facebook App ID from App settings → Basic: Instagram answers "Invalid platform app" if you do.
3. **Set up Instagram business login**: add the OAuth redirect URI shown in igauto Settings (`https://igauto.aijaz.cloud/oauth/instagram/callback`).
4. **Configure webhooks**: callback URL `https://igauto.aijaz.cloud/webhooks/instagram`, the verify token from igauto Settings. Subscribe to: `comments, live_comments, messages, messaging_postbacks, messaging_referral, messaging_seen, message_reactions, messaging_optins`.
5. App settings → Basic: privacy policy URL `https://igauto.aijaz.cloud/privacy`, deauthorize and data deletion callback URLs from igauto Settings.
6. Development mode: add your Instagram accounts as **Instagram testers** (App roles), accept the invite in the Instagram app (Settings → Apps and websites), then click **Connect account** in igauto.
7. **Going live**: in Development mode Meta only delivers webhooks for people who have a role on the app, so automations will not fire for ordinary followers. To automate real followers, complete Business Verification and submit **App Review** for `instagram_business_basic`, `instagram_business_manage_messages`, `instagram_business_manage_comments`, `instagram_business_content_publish`, `instagram_business_manage_insights` with **Advanced Access**, then switch the app to Live. The HUMAN_AGENT tag needs the separate Human Agent permission.

## Deploy (Docker, GitHub Actions)

Production runs on the Hostinger VPS in `/docker/igauto` (shows in hPanel → VPS → Docker Manager as **igauto**):
app + Postgres 16 + a daily `pg_dump` into `/docker/igauto/backups` (kept 14 days).
The app has no public port; the existing **caddy-proxy** project joins the `igauto_edge` network and serves
`https://igauto.aijaz.cloud` with a Let's Encrypt certificate.

Deploys run on the VPS itself: the Docker Manager project **igauto-deployer** (`deploy/deployer-compose.yml`) pulls `main`
from GitHub over HTTPS, runs `deploy/remote-deploy.sh` (builds the image on the VPS, keeps `.env`, data and backups)
and `deploy/caddy-setup.sh` (idempotent: adds the igauto site to Caddy with a graceful reload, and saves it in
`/docker/caddy-proxy/docker-compose.yml`), then exits. **To update: push to `main`, then Restart igauto-deployer in Docker Manager.**
GitHub Actions (`.github/workflows/test.yml`) runs the test suite on every push.

Secrets live only in `/docker/igauto/.env` on the VPS (created on the first deploy with random values):
`APP_SECRET`, `POSTGRES_PASSWORD`, `SETUP_CODE`.

**First login:** open https://igauto.aijaz.cloud, which asks for a setup code and your own email and password.
The setup code is printed in the app log until the owner account exists: hPanel → VPS → Docker Manager → igauto → Logs
(line "First-run setup code"). After the owner exists, setup is closed for good.

## Connect an AI agent (MCP)

Create an API key in Settings → API & MCP, then e.g. for Claude Code:

```bash
claude mcp add --transport http igauto https://igauto.aijaz.cloud/mcp --header "Authorization: Bearer iga_..."
```

The agent should start with the `get_flow_guide` tool, which documents the flow graph and automation formats.

## Competitor tracker: official API vs Apify

| Job | How |
| --- | --- |
| Read a business or creator page's profile and latest posts | Meta's official **Business Discovery** API (free). Needs one connected account with **Unified login** (graph.facebook.com). Pages are read 2 seconds apart; on Meta's rate limit the scan stops and the rest is retried an hour later. |
| Find pages in a niche (keyword or hashtag search) | **Apify** (`apify~instagram-scraper`). Meta's API cannot search Instagram by niche. |
| Read a personal (non-business) page | **Apify**, batched into one run per scan, only when Business Discovery can't read the page. |
| Add pages by username | Free, no Apify. |

Set the Apify API token, actor, max cost per run and monthly budget in Settings → Competitors & Apify. The token is stored
encrypted. Apify runs are capped per run (`maxTotalChargeUsd`) and stop once the month's tracked spend reaches the budget.
Scan history shows every run with its Meta API calls and Apify cost.

MCP tools: `list_competitor_niches`, `create_competitor_niche`, `update_competitor_niche`, `list_competitors`,
`add_competitors`, `remove_competitor`, `get_outlier_posts` (permalinks, captions, counts, outlier score),
`scan_competitors_now`, `find_more_competitors`, `list_competitor_scans`.

Test copy: `deploy/staging-deployer-compose.yml` + `deploy/staging-deploy.sh` build a separate copy at
https://igauto-test.aijaz.cloud with its own database and the production configuration copied once.

## AI, sales and giveaways: setup notes

- **AI provider**: Settings → AI providers → Add. Kinds: OpenAI, OpenRouter, Anthropic, OpenAI-compatible (base URL like `https://host/v1`), Anthropic-compatible (base URL like `https://host`). Pick a model and press Test.
- **AI assistant**: AI assistant page → pick the account (or all accounts), provider, write instructions and knowledge (products, prices, FAQ), set hand-off words, test in the chat box, then turn it on. Automations and flows still run first; the assistant answers DMs that nothing else answered.
- **Payments**: Sales → Payment setup shows one webhook URL per provider. Stripe: add the URL as a webhook endpoint for `checkout.session.completed` and paste its signing secret (`whsec_…`). Lemon Squeezy: add the URL with event `order_created` and paste the signing secret. Whop: create a webhook with the URL for `payment.succeeded` (and refund events) and paste its secret (`ws_…`). Polar: add the URL as a webhook endpoint (format Raw) for `order.paid` and `order.refunded` and paste its secret. Gumroad: paste the URL as the Ping URL. Other providers: send JSON with `ref`, `email`, `amount`, `currency`, `order_id`, `status` and header `X-Igauto-Signature: sha256=<HMAC of the body>`.
- Personal checkout links carry a reference (`client_reference_id` for Stripe Payment Links, `checkout[custom][igauto_ref]` for Lemon Squeezy, `reference_id` for Polar checkout links, `igauto_ref` otherwise; Whop links can't carry one) so the payment is matched to the person. Without it, igauto matches by the email the buyer typed.
- **Giveaways**: the follow check only works for people who have messaged your account (Instagram's rule); choose whether unknown follow status counts as eligible.

MCP tools: `list_ai_providers`, `get_ai_assistant`, `save_ai_assistant`, `test_ai_assistant`, `generate_reel_script`,
`list_reel_scripts`, `update_reel_script`, `list_products`, `create_product`, `create_sales_automation`, `list_orders`,
`get_sales_summary`, `create_giveaway`, `draw_giveaway`, `list_giveaways`, `list_ab_tests`, `get_ab_test`, `create_ab_test`,
`update_ab_test`, `pause_ab_test`, `end_ab_test`, `delete_ab_test`. An API key only reaches its own workspace.

## Instagram insights (posts and account)

- **Post insights page** and MCP `get_media_insights`, `list_post_insights`: every metric Instagram gives per post.
  Reels: views, reach, likes, comments, shares, saves, reposts, interactions, average watch time, total watch time, skip rate (first 3 s).
  Photo/carousel posts: the same counts plus follows, profile visits and profile actions (bio link, email...). Stories: plus replies, link taps, navigation.
  Unified login also gives views/likes/comments including ads (`total_*`). Rates are worked out from these (like, share, save, comment, follow per 1000 views, engagement by reach, hold rate).
- **Views over time** (`get_post_timeline`): igauto saves each recent post's numbers hourly for the first 48 hours, every 6 hours until day 7, daily until day 30
  (job `post_insights.tick`, tables `tracked_media` and `media_insight_snapshots`). Gives views per hour and views after 1h/2h/3h/6h/12h/24h/48h/72h/7d/14d/30d.
  Turn it off per account on the Post insights page or with `set_post_tracking`.
- **Account** (`get_account_insights`, Analytics): reach, views, accounts engaged, interactions, likes, comments, saves, shares, replies, reposts, follows and unfollows,
  profile link taps, profile views; split by content type and by followers vs non-followers; daily reach and follower count.
- **Audience** (`get_audience_insights`, Analytics > Audience): followers and engaged accounts by age, gender, country, city; followers online by hour. Needs 100+ followers / engagements.
- Not in Instagram's API (checked live Dec 28, 2026): follows and profile visits per reel (Instagram refuses them for reels), audience per post,
  view sources (Reels tab, Explore), retention graph.
- `node dist/server/cli/insights-check.js` prints, read-only, what Instagram gives for each connected account; the test copy runs it on every deploy.

## Posting media: upload through MCP, Google Drive and Dropbox links

Instagram downloads every photo and video from a public URL, and a Google Drive or Dropbox *share* link is a web page,
not the file, so Instagram can't use it. igauto therefore stores the file itself and gives Instagram its own
`https://<your domain>/media/...` URL. Ways in:

- `schedule_post` / New post: put a Google Drive or Dropbox share link in `media_urls` (Drive: Share > General access >
  "Anyone with the link"). igauto downloads it (also big Drive files with the "can't scan for viruses" page) and says
  clearly when the file isn't public. Plain public file URLs are still passed to Instagram as before.
- `upload_media` (MCP): the file as base64, up to 8 MB per call; bigger files in chunks (`final=false` gives an
  `upload_id`, then `upload_id` + `offset` per chunk, `final=true` on the last).
- `create_upload_link` (MCP) or `POST /api/v1/media/upload-link`: a one-time URL; `curl -T reel.mp4 "<upload_url>"`
  (PUT or POST, raw body, up to `MAX_MEDIA_MB`, default 300). Best for big videos from scripts, n8n or agents with a shell.
- `import_media_from_url` (MCP) or `POST /api/v1/media/import`: any public link, Drive or Dropbox.

Each gives a media id for `schedule_post` `media_ids` (`get_uploaded_media`, `list_uploaded_media`,
`delete_uploaded_media` too). A post can be scheduled while its media is still being processed; it publishes once ready.

Checks and fixes (ffmpeg/ffprobe in the Docker image), from Instagram's IG User Media specs:
- Photos: JPEG only, 8 MB max, feed photos 4:5 to 1.91:1. PNG/WebP/GIF become JPEG (transparent parts on white),
  larger than 1440 px wide is scaled down. HEIC is refused with a clear message.
- Videos: always repackaged as MP4 with the moov atom first (MOV too, no re-encoding). Re-encoded to H.264/AAC
  only when the codec, pixel format, frame rate (23-60), width (max 1920), bitrate (25 Mbps) or audio is off.
- Reels 3 s to 15 min, 300 MB; video stories 3 to 60 s, 100 MB. Refused before scheduling when the file breaks a rule.

Clean-up: media uploaded or imported this way is deleted 24 hours after its post is published
(`MEDIA_KEEP_AFTER_PUBLISH_HOURS`), or after 7 days if no scheduled post uses it (`MEDIA_KEEP_UNUSED_DAYS`);
`keep=true` keeps it. Files uploaded on the web pages are never deleted automatically. Uploads stop when the disk
would have less than `MEDIA_MIN_FREE_MB` (1024) free.

Live check on a test server: `MEDIA_CHECK_URLS="<drive link> …" MEDIA_CHECK_ACCOUNT=@name node dist/server/cli/media-check.js`
imports, then asks Instagram to create a container from igauto's URL and reports its processing status. It never publishes.

## Pinterest setup

1. Create an app on https://developers.pinterest.com (My apps > Connect app). Pinterest asks for a privacy policy URL: use `https://YOUR-DOMAIN/privacy` (terms: `/terms`).
2. In the app, add the redirect URI shown in igauto (Pinterest page > Accounts & setup, or Settings > Pinterest app): `https://YOUR-DOMAIN/oauth/pinterest/callback`.
3. Paste the App ID and App secret key into igauto, then press **Connect Pinterest** (live account: trends, analytics, boards) and, while the app has Trial access, **Connect sandbox** (Pins are created in Pinterest's sandbox, visible only to you; no video Pins there).
4. **Standard access** (public Pins): record a short video of the Connect Pinterest login and of scheduling a Pin in igauto, then in My apps press Upgrade and submit it. Until then Pinterest answers "Apps with Trial access may not create Pins in production" and igauto shows that on the Pin.

Trial-access apps get about 1,000 API calls a day, so igauto caches trend searches for 30 minutes, captures trackers once a day
and refreshes analytics once a day (or when you press Refresh). Pinterest has no board analytics API: board numbers are the
sum of their Pins' last-30-day numbers. Video files are uploaded to Pinterest by igauto (from an igauto upload or a public link).

MCP tools: `list_pinterest_accounts`, `list_pinterest_boards`, `create_pinterest_board`, `schedule_pin`, `list_pins`, `update_pin`,
`cancel_pin`, `research_pinterest_trends`, `get_featured_pinterest_trends`, `list_trend_trackers`, `create_trend_tracker`,
`get_tracked_keywords`, `capture_trends_now`, `write_pin_copy`, `get_pinterest_analytics`.

## TikTok setup

igauto uses **TikTok API for Business (Accounts API)**, not the developers.tiktok.com Content Posting API (that one posts private-only until an audit).

1. On business-api.tiktok.com: TikTok For Business account, register as developer, create a developer app with the **TikTok Accounts** scope, fill in TikTok's Accounts API Access Application Form (required since March 20, 2026). Permissions: user.info.basic, user.info.username, user.info.stats, user.info.profile, user.account.type, user.insights, video.list, video.insights, video.publish, video.upload, comment.list, comment.list.manage.
2. Redirect URL: `https://<your igauto>/oauth/tiktok/callback/` (TikTok requires the trailing slash). Privacy `/privacy`, terms `/terms`.
3. Settings > TikTok app: App ID, Secret and the "TikTok account holder authorization URL" from My Apps > App Detail > Basic Information.
4. Press **Verify media address** (igauto adds `<your igauto>/media/` as a URL-prefix property, writes TikTok's verification file into the upload folder and asks TikTok to verify it; TikTok only downloads post media from verified addresses) and **Turn on webhooks** (VIDEO + COMMENT events to `/webhooks/tiktok`, HMAC-SHA256 `Tiktok-Signature`).
5. TikTok page > Accounts & setup > Connect TikTok. Turn on Analytics in the TikTok app (insights start from that day).

What works: scheduled video and photo posts (videos are public; "send to TikTok inbox" drafts), AI-generated label, promotional / paid-partnership labels, first comment after publishing (no pin API), account insights (60 days, 24-48h delay), per-post insights (watch time, full-watch rate, retention, traffic sources, audience), comments inbox with reply/hide/like, comment auto-replies (public replies, random pick from several, once per person), TikTok competitor niches (Apify actor `clockworks~tiktok-scraper`).
Not possible through TikTok's API for this app: DMs and comment-to-DM (Business Messaging API needs TikTok's data security review and an Advanced Access or verified business account; the person must message first; comment-to-message only in US/VN/ID/TH), reading other accounts' posts (so competitors use Apify), pinning comments.

## YouTube setup

igauto uses the official **YouTube Data API v3** and **YouTube Analytics API** with a Google OAuth client in your own Google Cloud project.

1. console.cloud.google.com, signed in with the Google account that owns the channel: create a project, enable **YouTube Data API v3** and **YouTube Analytics API** (APIs & Services > Library).
2. Google Auth Platform: choose the **Personal** audience (only the Google account that created the app can log in; no Google verification, no 100-user cap, no 7-day token expiry). Create an OAuth client, type **Web application**, authorized redirect URI `https://<your igauto>/oauth/youtube/callback`, JavaScript origin `https://<your igauto>`. (With the External audience in "Testing", Google ends logins after 7 days.)
3. Settings > YouTube app: Client ID and Client secret (optional: an API key for reading competitor channels, and the daily budget for automatic work).
4. YouTube page > Channels & setup > Connect YouTube, pick the channel and allow everything.

Scopes: `youtube.force-ssl` (uploads, edits, comments) and `yt-analytics.readonly`.
Quota (Google defaults, Jan 2027): 100 uploads a day and 100 searches a day in their own buckets; everything else shares 10,000 units a day (reading 1 unit, reply / moderation / thumbnail / update / playlist add 50). Resets at midnight Pacific. igauto counts its own use (`youtube_quota` table, `get_youtube_quota`) and stops auto-replies, first comments and scans at the daily budget (default 8,000).
Not possible through YouTube's API: DMs, pinning or hearting comments, liking comments, community posts (pilot only), per-video impressions per traffic source. Custom thumbnails need a verified channel. Comments are polled every 10 minutes (no webhooks). Analytics are 48-72 hours behind.
Posting media goes through igauto's media preparation (made for Instagram: max 1920 px wide, `MAX_MEDIA_MB`, default 300 MB), so very large or 4K files are better scheduled from a direct link that YouTube gets as is (outside links are downloaded at upload time, up to `YOUTUBE_MAX_VIDEO_MB`, default 4096).

## Development

```bash
npm install
# Postgres with db/user/password "igauto"
npm run dev:server   # http://localhost:3000
npm run dev:web      # http://localhost:5173 (proxies to :3000)
npm test             # end-to-end tests against a fake Instagram API (needs database igauto_test)
```

`server/test/mock-graph.ts` is a fake Instagram Graph API + OAuth used by the tests; point `GRAPH_BASE_URL`, `IG_OAUTH_BASE_URL` and `IG_API_BASE_URL` at it to click through the app locally without a real Meta app.
