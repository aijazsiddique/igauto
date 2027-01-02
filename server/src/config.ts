import path from 'node:path';

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing required env var ${name}`);
  return v;
}

const nodeEnv = process.env.NODE_ENV ?? 'development';

export const config = {
  nodeEnv,
  isProd: nodeEnv === 'production',
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl: req('DATABASE_URL', nodeEnv === 'production' ? undefined : 'postgres://igauto:igauto@localhost:5432/igauto'),
  // 32+ char secret used to derive the encryption key for tokens and Meta app secret
  appSecret: req('APP_SECRET', nodeEnv === 'production' ? undefined : 'dev-only-insecure-secret-change-me-please-0000'),
  publicUrl: (process.env.PUBLIC_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
  uploadDir: path.resolve(process.env.UPLOAD_DIR ?? './uploads'),
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 25),
  // Media uploaded or imported for posts (MCP upload, upload links, Google Drive / Dropbox / URL import). Reels can be 300 MB.
  maxMediaMb: Number(process.env.MAX_MEDIA_MB ?? 300),
  // Auto-delete: posting media that no scheduled post uses is removed after this many days,
  // and media of published posts this many hours after publishing (Instagram has its own copy by then).
  mediaKeepUnusedDays: Number(process.env.MEDIA_KEEP_UNUSED_DAYS ?? 7),
  mediaKeepAfterPublishHours: Number(process.env.MEDIA_KEEP_AFTER_PUBLISH_HOURS ?? 24),
  // Refuse new uploads when the disk would have less than this free
  mediaMinFreeMb: Number(process.env.MEDIA_MIN_FREE_MB ?? 1024),
  graphBase: (process.env.GRAPH_BASE_URL ?? 'https://graph.instagram.com').replace(/\/$/, ''),
  graphVersion: process.env.GRAPH_API_VERSION ?? 'v25.0',
  igOauthBase: (process.env.IG_OAUTH_BASE_URL ?? 'https://www.instagram.com').replace(/\/$/, ''),
  igApiBase: (process.env.IG_API_BASE_URL ?? 'https://api.instagram.com').replace(/\/$/, ''),
  // Unified login (newer Meta apps): Facebook Login for Business + graph.facebook.com
  fbGraphBase: (process.env.FB_GRAPH_BASE_URL ?? 'https://graph.facebook.com').replace(/\/$/, ''),
  fbOauthBase: (process.env.FB_OAUTH_BASE_URL ?? 'https://www.facebook.com').replace(/\/$/, ''),
  // Pinterest API v5 (sandbox host is used for accounts connected in sandbox mode, e.g. while the app has Trial access)
  pinterestApiBase: (process.env.PINTEREST_API_BASE_URL ?? 'https://api.pinterest.com').replace(/\/$/, ''),
  pinterestSandboxApiBase: (process.env.PINTEREST_SANDBOX_API_BASE_URL ?? 'https://api-sandbox.pinterest.com').replace(/\/$/, ''),
  pinterestOauthBase: (process.env.PINTEREST_OAUTH_BASE_URL ?? 'https://www.pinterest.com').replace(/\/$/, ''),
  tiktokApiBase: (process.env.TIKTOK_API_BASE_URL ?? 'https://business-api.tiktok.com/open_api/v1.3').replace(/\/$/, ''),
  tiktokAuthBase: (process.env.TIKTOK_AUTH_BASE_URL ?? 'https://www.tiktok.com').replace(/\/$/, ''),
  // YouTube Data API v3, YouTube Analytics API v2 and Google OAuth (each can point at a fake server in tests)
  youtubeApiBase: (process.env.YOUTUBE_API_BASE_URL ?? 'https://www.googleapis.com/youtube/v3').replace(/\/$/, ''),
  youtubeUploadBase: (process.env.YOUTUBE_UPLOAD_BASE_URL ?? 'https://www.googleapis.com/upload/youtube/v3').replace(/\/$/, ''),
  youtubeAnalyticsBase: (process.env.YOUTUBE_ANALYTICS_BASE_URL ?? 'https://youtubeanalytics.googleapis.com/v2').replace(/\/$/, ''),
  googleAuthBase: (process.env.GOOGLE_AUTH_BASE_URL ?? 'https://accounts.google.com').replace(/\/$/, ''),
  googleTokenBase: (process.env.GOOGLE_TOKEN_BASE_URL ?? 'https://oauth2.googleapis.com').replace(/\/$/, ''),
  // Largest video igauto uploads to YouTube (MB). Posting media itself is still limited by MAX_MEDIA_MB.
  youtubeMaxVideoMb: Number(process.env.YOUTUBE_MAX_VIDEO_MB ?? 4096),
  runWorker: (process.env.RUN_WORKER ?? 'true') !== 'false',
  trustProxy: (process.env.TRUST_PROXY ?? 'true') !== 'false',
  logLevel: process.env.LOG_LEVEL ?? (nodeEnv === 'production' ? 'info' : 'debug'),
  // Max messages per second sent per account by broadcasts
  broadcastRatePerSec: Number(process.env.BROADCAST_RATE_PER_SEC ?? 5),
  // If set, first-run owner setup needs this code (shown in the server log until the owner exists)
  setupCode: (process.env.SETUP_CODE ?? '').trim(),
};

if (config.isProd && config.appSecret.length < 32) {
  throw new Error('APP_SECRET must be at least 32 characters in production');
}
