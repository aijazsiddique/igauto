import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { sql } from './db.js';
import { verifyApiKey } from './services/auth.js';
import { logger } from './logger.js';
import * as accounts from './services/accounts.js';
import * as contacts from './services/contacts.js';
import * as messaging from './services/messaging.js';
import * as flows from './services/flows.js';
import * as automations from './services/automations.js';
import * as broadcasts from './services/broadcasts.js';
import * as posts from './services/posts.js';
import * as insights from './services/insights.js';
import * as postInsights from './services/postInsights.js';
import * as media from './services/media.js';
import * as postMedia from './services/postMedia.js';
import * as competitors from './services/competitors.js';
import * as apify from './services/apify.js';
import { HttpError } from './util/errors.js';
import { inWs, requireWs, runWithContext } from './context.js';
import * as ai from './services/ai.js';
import * as aiAgent from './services/aiAgent.js';
import * as ideas from './services/ideas.js';
import * as sales from './services/sales.js';
import * as giveaways from './services/giveaways.js';
import * as abtests from './services/abtests.js';
import * as pinterest from './services/pinterest.js';
import { AI_DISCLOSURES } from './services/pinterest.js';
import * as pinTrends from './services/pinterestTrends.js';
import * as pinAnalytics from './services/pinterestAnalytics.js';
import * as pinAi from './services/pinterestAi.js';
import * as tiktok from './services/tiktok.js';
import * as ttPosts from './services/tiktokPosts.js';
import * as ttInsights from './services/tiktokInsights.js';
import * as ttComments from './services/tiktokComments.js';
import * as yt from './services/youtube.js';
import * as ytPosts from './services/youtubePosts.js';
import * as ytInsights from './services/youtubeInsights.js';
import * as ytComments from './services/youtubeComments.js';
import { FEATURED_INTERESTS, FEATURED_REGIONS, TREND_AGES, TREND_GENDERS, TREND_INTERESTS, TREND_REGIONS, TREND_TYPES } from './pinterestApi.js';

export const FLOW_GUIDE = `
# igauto flow graph format

A flow is { "nodes": [...], "edges": [...] }. Every node has a unique "id", a "type", optional "position" {x,y} and "data".
Edges connect nodes: { "source": nodeId, "sourceHandle": handle, "target": nodeId }.

## Node types and their output handles
- start      data {}                                      handles: "next"
- message    data MessageData (see below)                 handles: "next" (continue immediately), "btn:<buttonId>" for each postback button, "qr:<quickReplyId>" for each quick reply
- condition  data { match: "all"|"any", rules: [ { field, op, key?, value? } ] }   handles: "true", "false"
             field: tag | custom_field | is_follower | is_following | username | subscribed | in_window
             op: has | not_has (tag), eq | neq | contains | not_contains | gt | lt | is_set | not_set (custom_field/username), is_true | is_false (booleans)
- action     data { actions: [ { type, tag?, key?, value?, minutes? } ] }   handles: "next"
             type: add_tag | remove_tag | set_field | clear_field | subscribe | unsubscribe | pause_automation | resume_automation | notify
- delay      data { seconds }                             handles: "next"   (the 24h window still applies when it resumes)
- input      data { text, field_key, validation: any|email|phone|number|url, invalid_text?, quick_replies? }  handles: "next" (after a valid answer is saved to field_key)
- randomizer data { branches: [ { id, weight } ] }        handles: "r:<branchId>". Track it as an A/B test with create_ab_test (flow_id + node_id).
- webhook    data { url, method: POST|GET, headers?, save_to_field? }   handles: "next", "error". POSTs {account, contact, last_input}. The response may contain
             { "messages": ["text" | MessageData], "set_fields": {..}, "add_tags": [..], "remove_tags": [..] } and those are applied (good for AI replies).
- goto       data { flow_id }                             starts another flow
- checkout   data { product_id, text?, button_title? }    sends a personal checkout link for a product (create_product) as a button; handles: "next".
             Put an input step with field_key "email" (validation email) before it so the order knows the buyer's email. When the payment
             provider reports the payment, the buyer gets the product's buyer tag and the download message.
- end        data {}

## MessageData
{ "text"?: string (max 1000 chars, supports {{first_name}}, {{username}}, {{name}}, {{field.KEY}}, fallback {{first_name|friend}}),
  "buttons"?: [ { "id", "title" (<=20 chars), "type": "url"|"postback", "url"? } ]  (max 3, shown as a button template with the text),
  "quick_replies"?: [ { "id", "title" } ] (max 13, text only, ignored when buttons are present),
  "media"?: [ { "type": "image"|"video"|"audio"|"file", "url" } ]  (sent before the text),
  "cards"?: [ { "title", "subtitle"?, "image_url"?, "url"?, "buttons"? } ] (carousel, max 10) }

## Instagram rules the engine enforces
- You can only DM someone within 24 hours of their last message to you.
- A comment automation sends ONE private reply. To continue, the first message should have a postback button
  (e.g. "Send me the link"); the tap opens the 24h window and the flow continues from that button's edge.
- Quick replies and postback buttons can only be used inside flows.

## Example: comment "LINK" -> DM with button -> follow check -> send link
{
 "nodes": [
  {"id":"start","type":"start","data":{}},
  {"id":"m1","type":"message","data":{"text":"Hey {{first_name}}! Tap below and I'll send it 👇","buttons":[{"id":"b1","title":"Send me the link","type":"postback"}]}},
  {"id":"c1","type":"condition","data":{"match":"all","rules":[{"field":"is_follower","op":"is_true"}]}},
  {"id":"m2","type":"message","data":{"text":"Here you go: https://example.com"}},
  {"id":"m3","type":"message","data":{"text":"Please follow us first, then tap again 🙏","buttons":[{"id":"b2","title":"I followed","type":"postback"}]}},
  {"id":"a1","type":"action","data":{"actions":[{"type":"add_tag","tag":"lead"}]}}
 ],
 "edges": [
  {"source":"start","sourceHandle":"next","target":"m1"},
  {"source":"m1","sourceHandle":"btn:b1","target":"c1"},
  {"source":"c1","sourceHandle":"true","target":"m2"},
  {"source":"c1","sourceHandle":"false","target":"m3"},
  {"source":"m3","sourceHandle":"btn:b2","target":"c1"},
  {"source":"m2","sourceHandle":"next","target":"a1"}
 ]
}

# Automations (triggers)
trigger_type: comment | live_comment | dm_keyword | story_reply | story_mention | default_reply | welcome | ref_url | ice_breaker
config keys: keywords[], match (contains|exact|starts_with|any), media_mode (any|specific), media_ids[], public_reply_enabled,
public_replies[] (random pick, for comments), dm_enabled, once_per_contact, cooldown_minutes, add_tags[], ref (ref_url: ig.me/USERNAME?ref=VALUE),
question (ice_breaker, max 4 per account), exclude_replies, message (inline MessageData with link buttons only, used when no flow_id).
An automation runs either flow_id or config.message.
`;

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  const msg = err instanceof HttpError ? `${err.message}${err.details ? ' ' + JSON.stringify(err.details) : ''}` : (err as Error)?.message ?? String(err);
  return { content: [{ type: 'text' as const, text: `Error: ${msg}` }], isError: true };
}

type Handler<A> = (args: A) => Promise<unknown>;
function wrap<A>(fn: Handler<A>) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return fail(err);
    }
  };
}

const accountRef = z.string().describe('Instagram account: id from list_accounts, Instagram id, or @username');
const messageData = z
  .object({
    text: z.string().optional(),
    buttons: z.array(z.object({ id: z.string(), title: z.string(), type: z.enum(['url', 'postback']), url: z.string().optional() })).optional(),
    quick_replies: z.array(z.object({ id: z.string(), title: z.string() })).optional(),
    media: z.array(z.object({ type: z.enum(['image', 'video', 'audio', 'file']), url: z.string() })).optional(),
    cards: z.array(z.any()).optional(),
  })
  .describe('MessageData, see get_flow_guide');

async function acc(ref?: string) {
  return ref ? accounts.resolveAccount(ref) : undefined;
}

export function buildMcpServer(): McpServer {
  const server = new McpServer(
    { name: 'igauto', version: '1.0.0' },
    {
      instructions:
        'Tools to run Instagram DM and comment automation (like ManyChat) through the official Instagram API. Call get_flow_guide before building flows or automations. Respect the 24-hour messaging window. For content research, the competitor tracker tools (list_competitor_niches, list_competitors, get_outlier_posts) return competitor pages of a niche and their outlier posts with links. Pinterest: research_pinterest_trends and the trend tracker tools find rising search keywords, write_pin_copy drafts Pin titles and descriptions, schedule_pin publishes or schedules Pins, get_pinterest_analytics reports results. TikTok: schedule_tiktok_post publishes videos and photo posts, get_tiktok_account_insights and list_tiktok_video_insights report results, the tiktok comment and auto-reply tools manage comments (TikTok has no DM API for this kind of app), and competitor niches with platform "tiktok" track TikTok pages through Apify. YouTube: schedule_youtube_video uploads and schedules videos and Shorts, get_youtube_channel_insights / list_youtube_video_insights / get_youtube_video_insights report analytics (retention, traffic sources, audience), the youtube comment and auto-reply tools manage comments (YouTube has no DMs), and competitor niches with platform "youtube" track YouTube channels through the official YouTube Data API. YouTube calls use a daily Google quota: check get_youtube_quota before bulk work.',
    },
  );
  const t = server.registerTool.bind(server) as any;

  t('get_flow_guide', { title: 'Flow and automation format', description: 'Documentation for flow graphs, node types, MessageData and automation configs, with an example. Read this before creating flows or automations.', inputSchema: {} },
    wrap(async () => FLOW_GUIDE));

  // ---- accounts ----
  t('list_accounts', { description: 'List connected Instagram professional accounts and their status.', inputSchema: {} }, wrap(() => accounts.listAccounts()));
  t('sync_account', { description: 'Refresh an account profile (followers, picture) from Instagram.', inputSchema: { account: accountRef } },
    wrap(async (a: any) => accounts.syncAccount((await acc(a.account))!.id)));
  t('set_account_automation', { description: 'Turn all automations for an account on or off.', inputSchema: { account: accountRef, enabled: z.boolean() } },
    wrap(async (a: any) => accounts.updateAccount((await acc(a.account))!.id, { automation_enabled: a.enabled })));
  t('get_account_insights', { description: 'Every account-level Instagram metric for up to 30 days: reach, views, accounts engaged, interactions, likes, comments, saves, shares, replies, reposts, follows and unfollows, profile link taps, profile views; breakdowns by content type (reels, posts, stories, ads), followers vs non-followers, follows vs unfollows and contact button; daily reach and follower count. Instagram gives no view sources (Reels tab, Explore).', inputSchema: { account: accountRef, days: z.number().int().min(1).max(30).optional(), refresh: z.boolean().optional().describe('skip the 10-minute cache') } },
    wrap(async (a: any) => insights.accountInsights((await acc(a.account))!.id, a.days ?? 28, { refresh: a.refresh })));
  t('get_audience_insights', { description: 'Account audience: followers and engaged accounts by age, gender, country and city (this_week or this_month), and when followers are online by hour (last 30 days, busiest hours). Instagram gives this for the whole account only, not per post; needs 100+ followers / engagements.', inputSchema: { account: accountRef, timeframe: z.enum(['this_week', 'this_month']).optional(), refresh: z.boolean().optional() } },
    wrap(async (a: any) => insights.audienceInsights((await acc(a.account))!.id, a.timeframe ?? 'this_month', { refresh: a.refresh })));

  // ---- media & comments ----
  t('list_media', { description: 'List recent posts/reels of an account (ids are needed for post-specific comment automations).', inputSchema: { account: accountRef, limit: z.number().int().min(1).max(100).optional(), after: z.string().optional() } },
    wrap(async (a: any) => media.listIgMedia((await acc(a.account))!.id, a.limit ?? 25, a.after)));
  t('get_media_insights', { description: 'Every Instagram metric for one post, reel or story: views, reach, likes, comments, shares, saves, reposts, interactions; for reels average watch time, total watch time and skip rate (first 3 seconds); follows and profile visits where Instagram gives them; profile actions and story navigation breakdowns; Facebook cross-post views. Also rates (like, share, save, comment, follow per 1000 views, engagement by reach, hold rate, avg views per hour) and the views-over-time history igauto has saved (views per hour, views at 1h/3h/6h/24h/48h...). not_in_api lists what Instagram does not give per post.', inputSchema: { account: accountRef, media_id: z.string(), include_timeline: z.boolean().optional() } },
    wrap(async (a: any) => postInsights.mediaInsights((await acc(a.account))!.id, a.media_id, { timeline: a.include_timeline !== false })));
  t('list_post_insights', { description: 'Recent posts with their main metrics and rates side by side (views, reach, avg watch time, skip rate, like/share/save rate, follows...), to compare reels. Cached 5 minutes.', inputSchema: { account: accountRef, limit: z.number().int().min(1).max(50).optional(), type: z.enum(['all', 'reels', 'feed']).optional(), refresh: z.boolean().optional() } },
    wrap(async (a: any) => postInsights.listPostInsights((await acc(a.account))!.id, { limit: a.limit, type: a.type, refresh: a.refresh })));
  t('get_post_timeline', { description: 'Views over time for one post from igauto snapshots (hourly for the first 48h, every 6h to day 7, daily to day 30): each snapshot with views gained and views per hour, plus views at 1h, 2h, 3h, 6h, 12h, 24h, 48h, 72h, 7d, 14d, 30d. Posts are tracked automatically from when igauto first sees them.', inputSchema: { account: accountRef, media_id: z.string() } },
    wrap(async (a: any) => postInsights.postTimeline((await acc(a.account))!.id, a.media_id)));
  t('set_post_tracking', { description: 'Turn the automatic views-over-time snapshots of recent posts on or off for an account (on by default).', inputSchema: { account: accountRef, enabled: z.boolean() } },
    wrap(async (a: any) => postInsights.setPostTracking((await acc(a.account))!.id, a.enabled)));
  t('list_post_comments', { description: 'List comments on a post from Instagram.', inputSchema: { account: accountRef, media_id: z.string(), limit: z.number().int().max(100).optional() } },
    wrap(async (a: any) => media.listIgComments((await acc(a.account))!.id, a.media_id, a.limit ?? 50)));
  t('list_recent_comments', { description: 'Comments received through webhooks (newest first), with whether a reply/DM was sent.', inputSchema: { account: accountRef.optional(), limit: z.number().int().max(500).optional() } },
    wrap(async (a: any) => media.recentComments({ accountId: (await acc(a.account))?.id, limit: a.limit })));
  t('reply_to_comment', { description: 'Post a public reply to a comment.', inputSchema: { account: accountRef, comment_id: z.string(), message: z.string().min(1).max(2200) } },
    wrap(async (a: any) => media.replyComment((await acc(a.account))!.id, a.comment_id, a.message)));
  t('moderate_comment', { description: 'Hide, unhide or delete a comment.', inputSchema: { account: accountRef, comment_id: z.string(), action: z.enum(['hide', 'unhide', 'delete']) } },
    wrap(async (a: any) => {
      const id = (await acc(a.account))!.id;
      if (a.action === 'delete') return media.deleteComment(id, a.comment_id);
      return media.hideComment(id, a.comment_id, a.action === 'hide');
    }));

  // ---- inbox & contacts ----
  t('list_conversations', { description: 'Inbox: contacts with messages, newest first. in_window=true means you can message them now.', inputSchema: { account: accountRef.optional(), unread_only: z.boolean().optional(), search: z.string().optional(), limit: z.number().int().max(200).optional() } },
    wrap(async (a: any) => messaging.listConversations({ accountId: (await acc(a.account))?.id, unreadOnly: a.unread_only, search: a.search, limit: a.limit })));
  t('get_conversation', { description: 'Message history with one contact (oldest first).', inputSchema: { contact_id: z.string().uuid(), limit: z.number().int().max(200).optional() } },
    wrap(async (a: any) => ({ contact: await contacts.contactDetail(a.contact_id), messages: await messaging.listMessages(a.contact_id, a.limit ?? 50) })));
  t('send_message', { description: 'Send a DM to a contact. Only works within 24h of their last message (or 7 days with human_agent=true if your app has the Human Agent permission).', inputSchema: { contact_id: z.string().uuid(), message: messageData, human_agent: z.boolean().optional() } },
    wrap(async (a: any) => {
      const c = await contacts.getContact(a.contact_id);
      const account = await accounts.getAccount(c.account_id);
      const parsed = flows.messageDataSchema.parse(a.message);
      if ((parsed.buttons ?? []).some((b) => b.type === 'postback')) throw new HttpError(400, 'Use link buttons here; postback buttons work inside flows');
      return { message_ids: await messaging.sendMessageData(account, c, parsed as messaging.MessageData, { source: 'mcp', humanAgent: a.human_agent }) };
    }));
  t('list_contacts', { description: 'Search contacts (people who messaged or commented).', inputSchema: { account: accountRef.optional(), search: z.string().optional(), tag: z.string().optional(), in_window_only: z.boolean().optional(), limit: z.number().int().max(500).optional(), offset: z.number().int().optional() } },
    wrap(async (a: any) => contacts.listContacts({ accountId: (await acc(a.account))?.id, search: a.search, tag: a.tag, inWindowOnly: a.in_window_only, limit: a.limit, offset: a.offset })));
  t('get_contact', { description: 'Contact details: tags, custom fields, follow status, recent flow runs.', inputSchema: { contact_id: z.string().uuid() } },
    wrap((a: any) => contacts.contactDetail(a.contact_id)));
  t('update_contact', { description: 'Add/remove tags, set custom fields, notes, subscription, or pause automations for a contact (live chat takeover).', inputSchema: { contact_id: z.string().uuid(), add_tags: z.array(z.string()).optional(), remove_tags: z.array(z.string()).optional(), fields: z.record(z.string(), z.any()).optional(), notes: z.string().optional(), subscribed: z.boolean().optional(), pause_automation_minutes: z.number().int().nullable().optional() } },
    wrap((a: any) => { const { contact_id, ...patch } = a; return contacts.updateContact(contact_id, patch); }));
  t('list_tags', { description: 'All tags with contact counts.', inputSchema: {} },
    wrap(() => sql`SELECT t.name, t.color, (SELECT count(*)::int FROM contact_tags ct WHERE ct.tag_id = t.id) AS contacts FROM tags t WHERE ${inWs('t.workspace_id')} ORDER BY t.name`));
  t('list_custom_fields', { description: 'Custom field definitions.', inputSchema: {} }, wrap(() => sql`SELECT key, name, type FROM custom_fields WHERE ${inWs('workspace_id')} ORDER BY name`));
  t('create_custom_field', { description: 'Define a custom field.', inputSchema: { key: z.string().regex(/^[a-zA-Z0-9_]{1,64}$/), name: z.string(), type: z.enum(['text', 'number', 'email', 'phone', 'date', 'boolean']).optional() } },
    wrap((a: any) => sql`INSERT INTO custom_fields (workspace_id, key, name, type) VALUES (${requireWs()}, ${a.key}, ${a.name}, ${a.type ?? 'text'}) ON CONFLICT (workspace_id, key) DO UPDATE SET name = EXCLUDED.name, type = EXCLUDED.type RETURNING key, name, type`));

  // ---- flows ----
  t('list_flows', { description: 'List flows.', inputSchema: { account: accountRef.optional() } }, wrap(async (a: any) => flows.listFlows((await acc(a.account))?.id)));
  t('get_flow', { description: 'Get a flow including its graph.', inputSchema: { flow_id: z.string().uuid() } }, wrap((a: any) => flows.getFlow(a.flow_id)));
  t('create_flow', { description: 'Create a flow from a graph (see get_flow_guide). Leave account empty to share it across accounts.', inputSchema: { name: z.string(), description: z.string().optional(), account: accountRef.optional(), graph: z.object({ nodes: z.array(z.any()), edges: z.array(z.any()) }) } },
    wrap(async (a: any) => flows.createFlow({ name: a.name, description: a.description, account_id: (await acc(a.account))?.id ?? null, graph: a.graph })));
  t('update_flow', { description: 'Replace a flow graph and/or rename it.', inputSchema: { flow_id: z.string().uuid(), name: z.string().optional(), description: z.string().optional(), graph: z.object({ nodes: z.array(z.any()), edges: z.array(z.any()) }).optional() } },
    wrap((a: any) => flows.updateFlow(a.flow_id, { name: a.name, description: a.description, graph: a.graph })));
  t('delete_flow', { description: 'Delete a flow.', inputSchema: { flow_id: z.string().uuid() } }, wrap(async (a: any) => { await flows.deleteFlow(a.flow_id); return { ok: true }; }));
  t('get_flow_stats', { description: 'Runs, completions, button clicks for a flow.', inputSchema: { flow_id: z.string().uuid() } }, wrap((a: any) => flows.flowStats(a.flow_id)));
  t('start_flow_for_contact', { description: 'Start a flow for a contact now (contact must be inside the 24h window).', inputSchema: { flow_id: z.string().uuid(), contact_id: z.string().uuid() } },
    wrap(async (a: any) => {
      const c = await contacts.getContact(a.contact_id);
      if (!contacts.inWindow(c)) throw new messaging.OutsideWindowError();
      return { run_id: await flows.startFlow(a.flow_id, await accounts.getAccount(c.account_id), c, { trigger: 'mcp' }) };
    }));

  // ---- automations ----
  const autoInput = {
    name: z.string(),
    trigger_type: z.enum(automations.TRIGGER_TYPES),
    account: accountRef.optional().describe('Leave empty to apply to all accounts'),
    flow_id: z.string().uuid().nullable().optional(),
    config: z.record(z.string(), z.any()).optional().describe('See get_flow_guide, "Automations" section'),
    active: z.boolean().optional(),
    priority: z.number().int().optional(),
  };
  t('list_automations', { description: 'List automations (triggers) with how often they fired.', inputSchema: { account: accountRef.optional() } },
    wrap(async (a: any) => automations.listAutomations((await acc(a.account))?.id)));
  t('get_automation', { description: 'Get one automation with stats.', inputSchema: { automation_id: z.string().uuid() } },
    wrap(async (a: any) => ({ ...(await automations.getAutomation(a.automation_id)), stats: await automations.automationStats(a.automation_id) })));
  t('create_automation', { description: 'Create a trigger such as comment keyword -> DM, DM keyword, story mention/reply, welcome, default reply, ig.me ref link or ice breaker.', inputSchema: autoInput },
    wrap(async (a: any) => automations.createAutomation({ name: a.name, trigger_type: a.trigger_type, account_id: (await acc(a.account))?.id ?? null, flow_id: a.flow_id ?? null, config: a.config ?? {}, active: a.active, priority: a.priority })));
  t('update_automation', { description: 'Update fields of an automation (only the ones you pass).', inputSchema: { automation_id: z.string().uuid(), ...Object.fromEntries(Object.entries(autoInput).map(([k, v]) => [k, (v as any).optional()])) } },
    wrap(async (a: any) => {
      const patch: any = {};
      for (const k of ['name', 'trigger_type', 'flow_id', 'config', 'active', 'priority']) if (a[k] !== undefined) patch[k] = a[k];
      if (a.account !== undefined) patch.account_id = a.account ? (await acc(a.account))!.id : null;
      return automations.updateAutomation(a.automation_id, patch);
    }));
  t('delete_automation', { description: 'Delete an automation.', inputSchema: { automation_id: z.string().uuid() } },
    wrap(async (a: any) => { await automations.deleteAutomation(a.automation_id); return { ok: true }; }));

  // ---- broadcasts ----
  const segment = z.object({ tags_any: z.array(z.string()).optional(), tags_all: z.array(z.string()).optional(), exclude_tags: z.array(z.string()).optional(), field_equals: z.record(z.string(), z.string()).optional(), is_follower: z.boolean().optional() });
  t('preview_broadcast_audience', { description: 'How many contacts match a segment and how many are reachable now (inside the 24h window).', inputSchema: { account: accountRef, segment: segment.optional() } },
    wrap(async (a: any) => broadcasts.previewSegment((await acc(a.account))!.id, a.segment ?? {})));
  t('create_broadcast', { description: 'Send a message or flow to a segment. Only contacts inside the 24h window receive it (Instagram rule); others are skipped.', inputSchema: { account: accountRef, name: z.string(), flow_id: z.string().uuid().optional(), message: messageData.optional(), segment: segment.optional(), send_now: z.boolean().optional(), scheduled_at: z.string().optional().describe('ISO time with offset') } },
    wrap(async (a: any) => broadcasts.createBroadcast({ account_id: (await acc(a.account))!.id, name: a.name, flow_id: a.flow_id ?? null, message: a.message ?? null, segment: a.segment ?? {}, scheduled_at: a.scheduled_at ?? null }, !!a.send_now)));
  t('list_broadcasts', { description: 'Broadcasts with delivery counts.', inputSchema: { account: accountRef.optional() } }, wrap(async (a: any) => broadcasts.listBroadcasts((await acc(a.account))?.id)));

  // ---- publishing ----
  t('schedule_post', { description: 'Publish now or schedule an image, carousel, reel or story. Give the media as media_ids (from upload_media, create_upload_link or import_media_from_url) and/or media_urls: a public file URL, or a Google Drive or Dropbox share link (igauto downloads it, checks it and hosts it itself; the Drive file must be shared "Anyone with the link"). igauto checks photos and videos against Instagram\'s specs and fixes the format when it can (PNG/WebP to JPEG, MOV to MP4, H.264/AAC). Media still being processed is fine: the post publishes once it is ready. Set is_ai_generated true to add Instagram\'s AI info label. Set first_comment to have igauto add that comment on the post right after it goes live (usually within a minute; not for stories). Instagram\'s API cannot pin comments, so pin it in the Instagram app (the post\'s permalink is in list_scheduled_posts).', inputSchema: { account: accountRef, post_type: z.enum(posts.POST_TYPES), media_ids: z.array(z.string().uuid()).max(10).optional().describe('Uploaded media ids, in order'), media_urls: z.array(z.string()).max(10).optional().describe('Public file URLs or Google Drive / Dropbox share links, in order (after media_ids)'), caption: z.string().optional(), scheduled_at: z.string().optional().describe('ISO time with offset, e.g. 2026-12-31T18:00:00+03:00. Omit to publish now.'), publish_at: z.string().optional().describe('Same as scheduled_at'), share_to_feed: z.boolean().optional(), is_ai_generated: z.boolean().optional().describe('Add Instagram\'s "AI info" label (you disclose the media was made or edited with AI). Default false. Instagram expects it on realistic AI-made photos and videos.'), first_comment: z.string().max(posts.FIRST_COMMENT_MAX).optional().describe('Comment igauto posts on the post right after it publishes (up to 2200 characters, 30 hashtags). Not for stories. Instagram\'s API cannot pin it: pin it in the Instagram app.') } },
    wrap(async (a: any) => posts.createPost({ account_id: (await acc(a.account))!.id, post_type: a.post_type, media_ids: a.media_ids ?? [], media_urls: a.media_urls ?? [], caption: a.caption ?? '', scheduled_at: a.scheduled_at ?? a.publish_at, share_to_feed: a.share_to_feed ?? true, is_ai_generated: a.is_ai_generated ?? false, first_comment: a.first_comment })));

  // ---- media upload for posts ----
  const mediaOut = async (r: any, waitSeconds: number) => ('stored_name' in r ? postMedia.present(await postMedia.waitForMedia(r.id, waitSeconds)) : r);
  t('upload_media', { description: 'Upload a photo or video straight through MCP as base64, for schedule_post (no public link needed). Up to 8 MB of file data per call: for a bigger file send chunks (first call final=false gives an upload_id; then send each next chunk with upload_id and offset; final=true on the last), or use create_upload_link (best for big videos when you can run curl/HTTP) or import_media_from_url. Returns a media id; pass it in schedule_post media_ids. igauto checks the file against Instagram\'s specs and converts it when needed (PNG/WebP to JPEG, MOV to MP4, H.264/AAC). Posting media is deleted automatically 24 hours after its post is published, or after 7 days if no post uses it (keep=true to keep it).', inputSchema: { filename: z.string().max(200).describe('e.g. reel.mp4 or photo.jpg'), content_base64: z.string().describe('The file (or this chunk) as base64. A data: URL prefix is fine.'), mime_type: z.string().optional().describe('Optional; the real type is detected from the bytes'), upload_id: z.string().uuid().optional().describe('From the first chunk call'), offset: z.number().int().min(0).optional().describe('Byte offset of this chunk (= bytes sent so far); checked to keep chunks in order'), final: z.boolean().optional().describe('false = more chunks follow. Default true.'), keep: z.boolean().optional().describe('Keep the file (no automatic delete)') } },
    wrap(async (a: any) => mediaOut(await postMedia.uploadBase64(a), 30)));
  t('create_upload_link', { description: 'Make a one-time upload URL for a big photo or video (up to the server limit, 300 MB by default). PUT or POST the raw file as the request body (curl -T reel.mp4 "<upload_url>"); the answer is the media with its id. Use it from n8n, a script or any agent that can make HTTP requests. Then pass the media id in schedule_post media_ids. GET on the same URL shows the status.', inputSchema: { filename: z.string().max(200).optional(), mime_type: z.string().optional(), expires_minutes: z.number().int().min(5).max(1440).optional().describe('Default 60'), keep: z.boolean().optional().describe('Keep the file (no automatic delete)') } },
    wrap((a: any) => postMedia.createUploadLink(a)));
  t('import_media_from_url', { description: 'igauto downloads a photo or video from a link and hosts it itself: Google Drive share links (file must be shared "Anyone with the link"), Dropbox share links, or any public file URL. Big Drive files (virus-scan warning page) work too. Waits up to wait_seconds (default 45) for the download and check; if it is still running the answer says so and you can call get_uploaded_media later, or pass the id to schedule_post right away.', inputSchema: { url: z.string().url(), filename: z.string().max(200).optional(), wait_seconds: z.number().int().min(0).max(120).optional(), keep: z.boolean().optional() } },
    wrap(async (a: any) => mediaOut(await postMedia.startImport(a.url, { filename: a.filename, keep: a.keep }), a.wait_seconds ?? 45)));
  t('get_uploaded_media', { description: 'Status of an uploaded or imported media file: downloading, processing, ready (with its public url, size, length, what was converted and which post types it fits) or error (why).', inputSchema: { media_id: z.string().uuid(), wait_seconds: z.number().int().min(0).max(60).optional() } },
    wrap(async (a: any) => postMedia.present(await postMedia.waitForMedia(a.media_id, a.wait_seconds ?? 0))));
  t('list_uploaded_media', { description: 'Media files uploaded to igauto (newest first), with status and ids.', inputSchema: { status: z.enum(['downloading', 'processing', 'ready', 'error']).optional(), limit: z.number().int().min(1).max(200).optional() } },
    wrap((a: any) => postMedia.listPostingMedia(a)));
  t('delete_uploaded_media', { description: 'Delete an uploaded media file (refused while a scheduled post still uses it).', inputSchema: { media_id: z.string().uuid() } },
    wrap((a: any) => postMedia.deletePostingMedia(a.media_id)));
  t('list_scheduled_posts', { description: 'Scheduled and published posts, with each post\'s first comment and its status (first_comment_status: pending, posted or failed; first_comment_error says why it failed).', inputSchema: { account: accountRef.optional() } }, wrap(async (a: any) => posts.listPosts((await acc(a.account))?.id)));
  t('set_first_comment', { description: 'Add, change or remove the first comment of a post from schedule_post. On a scheduled post it is saved and posted right after the post goes live. On a published post whose first comment is missing or failed, igauto posts it now (a public comment). Empty text removes it (scheduled posts only). Instagram\'s API cannot pin comments: pin it in the Instagram app.', inputSchema: { post_id: z.string().uuid(), text: z.string().max(posts.FIRST_COMMENT_MAX).describe('Comment text; empty string removes it') } },
    wrap((a: any) => posts.setFirstComment(a.post_id, a.text)));
  t('cancel_scheduled_post', { description: 'Cancel a scheduled post.', inputSchema: { post_id: z.string().uuid() } }, wrap((a: any) => posts.cancelPost(a.post_id)));
  t('get_publishing_limit', { description: 'How many posts the account can still publish in the current 24h period.', inputSchema: { account: accountRef } },
    wrap(async (a: any) => posts.publishingLimit((await acc(a.account))!.id)));


  // ---- competitor outlier tracker ----
  const nicheRef = z.string().describe('Niche id or name from list_competitor_niches');
  t('list_competitor_niches', { description: 'Competitor niches being tracked, with how many pages and outlier posts each has, scan days and when the next scan runs.', inputSchema: {} },
    wrap(async () => competitors.listNiches()));
  t('create_competitor_niche', {
    description: 'Start tracking a niche on Instagram (default) or TikTok. igauto finds target_count competitor pages (needs Apify set up in Settings; neither Meta\'s nor TikTok\'s API can search by niche) and/or uses the usernames you give, then scans them on scan_days. Instagram scans use Meta\'s official Business Discovery API first; TikTok pages are read through Apify only (TikTok has no official API for other accounts).',
    inputSchema: {
      name: z.string().describe('Niche, e.g. "couples budgeting"'),
      platform: z.enum(['instagram', 'tiktok', 'youtube']).optional().describe('Which platform\'s pages to track (default instagram). A niche tracks one platform. YouTube niches use the official YouTube Data API (no Apify); give channels as @handle, channel link or UC... id.'),
      target_count: z.number().int().min(1).max(200).optional().describe('How many competitor pages to track (default 10)'),
      keywords: z.array(z.string()).optional().describe('Search terms for finding pages (default: the name)'),
      hashtags: z.array(z.string()).optional().describe('Hashtags whose post authors become candidates'),
      usernames: z.array(z.string()).optional().describe('Competitor usernames or profile links you already know'),
      min_followers: z.number().int().optional(), max_followers: z.number().int().optional(),
      scan_days: z.array(z.number().int().min(0).max(6)).optional().describe('0=Sunday..6=Saturday (default Monday and Thursday)'),
      scan_hour: z.number().int().min(0).max(23).optional().describe('Local hour (default 9)'),
      timezone: z.string().optional().describe('IANA time zone (default Asia/Qatar)'),
      posts_per_scan: z.number().int().min(5).max(100).optional(),
      outlier_threshold: z.number().min(1.2).max(100).optional().describe('Outlier = this many times the page\'s median views or engagement (default 3)'),
      discover: z.boolean().optional().describe('Search for pages now (default true)'),
    },
  }, wrap(async (a: any) => {
    const { usernames, discover, ...rest } = a;
    return competitors.createNiche(rest, { usernames, discover: discover !== false, trigger: 'mcp' });
  }));
  t('update_competitor_niche', { description: 'Change a niche: target_count, keywords, hashtags, follower range, scan_days, scan_hour, timezone, posts_per_scan, outlier_threshold, active.', inputSchema: {
      niche: nicheRef, name: z.string().optional(), target_count: z.number().int().optional(), keywords: z.array(z.string()).optional(), hashtags: z.array(z.string()).optional(),
      min_followers: z.number().int().optional(), max_followers: z.number().int().nullable().optional(), scan_days: z.array(z.number().int().min(0).max(6)).optional(),
      scan_hour: z.number().int().optional(), timezone: z.string().optional(), posts_per_scan: z.number().int().optional(), outlier_threshold: z.number().optional(), active: z.boolean().optional() } },
    wrap(async (a: any) => {
      const { niche, ...rest } = a;
      return competitors.updateNiche((await competitors.resolveNiche(niche)).id, rest);
    }));
  t('list_competitors', { description: 'Competitor pages of a niche with followers, bio, data source (official API or Apify), last scan, number of outlier posts and best outlier score.', inputSchema: { niche: nicheRef } },
    wrap(async (a: any) => {
      const n = await competitors.resolveNiche(a.niche);
      const rows = await competitors.listCompetitors(n.id);
      return rows.map((c: any) => ({ ...c, profile_url: competitors.profileUrl(n.platform, c.username, c.ig_user_id) }));
    }));
  t('add_competitors', { description: 'Add competitor pages to a niche by username or profile link, then scan them.', inputSchema: { niche: nicheRef, usernames: z.array(z.string()).min(1).max(100), scan: z.boolean().optional() } },
    wrap(async (a: any) => {
      const n = await competitors.resolveNiche(a.niche);
      const r = await competitors.addCompetitors(n.id, a.usernames, 'mcp');
      if (r.added.length && a.scan !== false) await competitors.requestScan(n.id, 'mcp');
      return r;
    }));
  t('remove_competitor', { description: 'Stop tracking a competitor page (deletes its saved posts).', inputSchema: { niche: nicheRef, competitor: z.string().describe('Competitor id or username') } },
    wrap(async (a: any) => {
      const n = await competitors.resolveNiche(a.niche);
      return competitors.deleteCompetitor((await competitors.resolveCompetitor(a.competitor, n.id)).id);
    }));
  t('get_outlier_posts', {
    description: 'Outlier posts of competitors: posts with views (Reels/videos) or likes+comments far above that page\'s median. Returns permalink, caption, hashtags, counts, outlier score (x times the median), metric, posted time and media links. Use to find content ideas that are proven in a niche.',
    inputSchema: {
      niche: nicheRef.optional().describe('Leave out for all niches'),
      competitor: z.string().optional().describe('Only this competitor (id or username)'),
      since_days: z.number().int().min(1).max(3650).optional().describe('Only posts published in the last N days'),
      min_score: z.number().optional().describe('Minimum outlier score (default: the niche threshold)'),
      sort: z.enum(['score', 'recent', 'views', 'engagement']).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      include_all_posts: z.boolean().optional().describe('Return all saved posts, not only outliers'),
    },
  }, wrap(async (a: any) => {
    const n = a.niche ? await competitors.resolveNiche(a.niche) : undefined;
    const c = a.competitor ? await competitors.resolveCompetitor(a.competitor, n?.id) : undefined;
    const rows = await competitors.listPosts({ nicheId: n?.id, competitorId: c?.id, outliersOnly: !a.include_all_posts, sinceDays: a.since_days, minScore: a.min_score, sort: a.sort, limit: a.limit ?? 50 });
    return rows;
  }));
  t('scan_competitors_now', { description: 'Queue a scan of a niche now (reads latest posts and recalculates outliers). Results appear in a few minutes; check list_competitor_niches for scan_status.', inputSchema: { niche: nicheRef } },
    wrap(async (a: any) => competitors.requestScan((await competitors.resolveNiche(a.niche)).id, 'mcp')));
  t('find_more_competitors', { description: 'Search for more competitor pages until the niche has target_count pages (uses Apify, which costs money from the Apify account in Settings).', inputSchema: { niche: nicheRef } },
    wrap(async (a: any) => competitors.requestDiscovery((await competitors.resolveNiche(a.niche)).id, 'mcp')));
  t('list_competitor_scans', { description: 'Recent discovery and scan runs with counts, official API calls, Apify runs and Apify cost.', inputSchema: { niche: nicheRef.optional(), limit: z.number().int().min(1).max(100).optional() } },
    wrap(async (a: any) => {
      const n = a.niche ? await competitors.resolveNiche(a.niche) : undefined;
      return { apify: await apify.publicApifySettings(), scans: await competitors.listScans(n?.id, a.limit ?? 20) };
    }));


  // ---- AI assistant for DMs ----
  t('list_ai_providers', { description: 'AI providers set up in igauto (OpenAI, OpenRouter, Claude or compatible APIs) with their default model. Keys are never returned.', inputSchema: {} },
    wrap(() => ai.listProviders()));
  t('get_ai_assistant', { description: 'The AI DM assistants: which account, on/off, provider, model, instructions, knowledge (FAQ, products, prices), hand-off settings and replies/hand-offs in the last 7 days.', inputSchema: {} },
    wrap(async () => {
      const list = await aiAgent.listAgents();
      return Promise.all(list.map(async (g: any) => ({ ...g, knowledge: (await aiAgent.getAgent(g.id)).knowledge })));
    }));
  const agentFields = {
    account: accountRef.optional().describe('Leave empty for every account of the workspace'),
    name: z.string().optional(), active: z.boolean().optional(), provider_id: z.string().uuid().nullable().optional(), model: z.string().optional(),
    instructions: z.string().optional().describe('Tone and rules for the assistant'), knowledge: z.string().optional().describe('FAQ, product notes, prices, links the assistant may use'),
    handoff_keywords: z.array(z.string()).optional(), handoff_message: z.string().optional(), handoff_tag: z.string().optional(),
    pause_minutes: z.number().int().optional(), max_replies_per_day: z.number().int().optional(), reply_delay_seconds: z.number().int().optional(),
    history_messages: z.number().int().optional(), max_tokens: z.number().int().optional(), temperature: z.number().nullable().optional(),
  };
  t('save_ai_assistant', { description: 'Create the AI DM assistant, or update it when assistant_id is given. When on, it answers DMs that no flow or keyword automation handles (welcome and default replies are skipped), only inside the 24h window, and hands off to a person (tag + pause) when unsure.', inputSchema: { assistant_id: z.string().uuid().optional(), ...agentFields } },
    wrap(async (a: any) => {
      const { assistant_id, account, ...rest } = a;
      const patch: any = { ...rest };
      if (account !== undefined) patch.account_id = account ? (await acc(account))!.id : null;
      return assistant_id ? aiAgent.updateAgent(assistant_id, patch) : aiAgent.createAgent(patch);
    }));
  t('test_ai_assistant', { description: 'Try the AI assistant on a made-up conversation. Nothing is sent to Instagram. Returns the reply and whether it would hand off.', inputSchema: { assistant_id: z.string().uuid(), messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() })).min(1) } },
    wrap((a: any) => aiAgent.testAgent({ agent_id: a.assistant_id, messages: a.messages })));

  // ---- Reel scripts from outlier posts ----
  t('generate_reel_script', { description: 'Write Reel hooks, a beat-by-beat script, caption and hashtags for your account from competitor outlier posts (ids from get_outlier_posts). Waits for the result (up to about 3 minutes). Uses the workspace AI provider.', inputSchema: {
      post_ids: z.array(z.string().uuid()).min(1).max(3), account: accountRef.optional().describe('Your account the Reel is for (its brand notes are used)'),
      notes: z.string().optional().describe('Anything the script should include or avoid'), provider_id: z.string().uuid().optional(), model: z.string().optional() } },
    wrap(async (a: any) => ideas.generateAndWait({ post_ids: a.post_ids, account_id: (await acc(a.account))?.id ?? null, notes: a.notes, provider_id: a.provider_id ?? null, model: a.model })));
  t('list_reel_scripts', { description: 'Saved Reel scripts with hooks, beats, caption, hashtags, status (ready, planned, posted, archived) and the competitor post they came from.', inputSchema: { status: z.enum(ideas.IDEA_STATUSES).optional(), limit: z.number().int().min(1).max(200).optional() } },
    wrap((a: any) => ideas.listIdeas({ status: a.status, limit: a.limit ?? 50 })));
  t('update_reel_script', { description: 'Edit a saved Reel script or set its status (ready, planned, posted, archived).', inputSchema: { script_id: z.string().uuid(), status: z.enum(['ready', 'planned', 'posted', 'archived']).optional(), title: z.string().optional(), hooks: z.array(z.string()).optional(), caption: z.string().optional(), hashtags: z.array(z.string()).optional(), cta: z.string().optional(), user_notes: z.string().optional() } },
    wrap((a: any) => { const { script_id, ...rest } = a; return ideas.updateIdea(script_id, rest); }));

  // ---- Sales in DMs ----
  t('list_products', { description: 'Digital products sold in DMs, with checkout link, download link, buyer tag, paid orders and revenue.', inputSchema: {} }, wrap(() => sales.listProducts()));
  t('create_product', { description: 'Add a product to sell in DMs. checkout_url is your Stripe Payment Link, Lemon Squeezy, Gumroad, Whop, Polar or other checkout page; delivery_url is the download link sent after payment. Then use a flow "checkout" step (see get_flow_guide) or create_sales_automation.', inputSchema: {
      name: z.string(), price_text: z.string().optional().describe('Shown in the message, e.g. "$9"'), checkout_url: z.string().url(), delivery_url: z.string().url().optional(),
      delivery_message: z.string().optional(), buyer_tag: z.string().optional(), description: z.string().optional() } },
    wrap((a: any) => sales.createProduct(a)));
  t('create_sales_automation', { description: 'Create a ready-made sales flow for a product: keyword (DM or comment) -> ask for email -> personal checkout link. It is created turned OFF; turn it on with update_automation after checking it.', inputSchema: {
      product_id: z.string().uuid(), keyword: z.string(), trigger: z.enum(['dm_keyword', 'comment']).optional(), account: accountRef.optional(), ask_email: z.boolean().optional() } },
    wrap(async (a: any) => sales.createSalesAutomation(a.product_id, { keyword: a.keyword, trigger: a.trigger, ask_email: a.ask_email, account_id: (await acc(a.account))?.id ?? null })));
  t('list_orders', { description: 'Orders: pending checkout links and paid orders with email, amount, provider, delivery status.', inputSchema: { status: z.enum(['pending', 'paid', 'refunded', 'cancelled']).optional(), search: z.string().optional(), limit: z.number().int().max(500).optional() } },
    wrap((a: any) => sales.listOrders({ status: a.status, search: a.search, limit: a.limit })));
  t('get_sales_summary', { description: 'Paid orders, pending links and revenue for the last N days.', inputSchema: { days: z.number().int().min(1).max(3650).optional() } },
    wrap((a: any) => sales.salesSummary(a.days ?? 30)));

  // ---- Giveaways ----
  const ruleShape = {
    winners: z.number().int().min(1).max(50).optional(), backups: z.number().int().min(0).max(20).optional(), keyword: z.string().optional().describe('Comment must contain this'),
    min_mentions: z.number().int().min(0).max(10).optional().describe('Friends the comment must tag'), one_entry_per_person: z.boolean().optional(), include_replies: z.boolean().optional(),
    exclude_own_account: z.boolean().optional(), exclude_usernames: z.array(z.string()).optional(), ends_at: z.string().optional().describe('ISO time; later comments do not count'),
    must_follow: z.boolean().optional(), unknown_follow: z.enum(['exclude', 'include']).optional().describe('Instagram only shows follow status for people who messaged the account'),
  };
  t('create_giveaway', { description: 'Set up a giveaway on one of your posts (media id from list_media) with rules. Then call draw_giveaway.', inputSchema: { account: accountRef, media_id: z.string(), title: z.string().optional(), ...ruleShape } },
    wrap(async (a: any) => {
      const { account, media_id, title, ...rules } = a;
      return giveaways.createGiveaway({ account_id: (await acc(account))!.id, media_id, title, rules });
    }));
  t('draw_giveaway', { description: 'Read all comments of the giveaway post, apply the rules and pick winners and backups at random (secure random). Waits up to about 2 minutes for the result.', inputSchema: { giveaway_id: z.string().uuid() } },
    wrap(async (a: any) => {
      await giveaways.getGiveaway(a.giveaway_id);
      await giveaways.runDraw(a.giveaway_id);
      return giveaways.getGiveaway(a.giveaway_id);
    }));
  t('list_giveaways', { description: 'Giveaways with status, comment counts and winners.', inputSchema: {} }, wrap(() => giveaways.listGiveaways()));

  // ---- A/B tests ----
  const versionShape = z.object({
    name: z.string().max(60).optional().describe('Short label, e.g. "Short text"'),
    weight: z.number().int().min(0).max(100).optional().describe('Share of new people (default 50)'),
    message: messageData.nullable().optional().describe('DM this version sends instead of the automation\'s own (link buttons only). Leave out for "same as the automation".'),
    flow_id: z.string().uuid().nullable().optional().describe('Flow this version starts instead of the automation\'s own (duplicate the current flow with its own tools and edit it)'),
    public_replies: z.array(z.string().min(1).max(300)).max(20).nullable().optional().describe('Comment automations: public replies this version posts instead of the automation\'s own'),
  });
  const testSettings = {
    goal: z.enum(abtests.GOALS).optional().describe('What decides the winner: clicks (link button taps), replies (DM or button tap within 24h), sales (paid within 7 days), revenue (per person reached). Default clicks.'),
    min_sends: z.number().int().min(10).max(100000).optional().describe('People each version must reach before a winner is called (default 100)'),
    confidence: z.union([z.literal(0.9), z.literal(0.95), z.literal(0.99)]).optional().describe('How sure the test must be (default 0.95)'),
    auto_apply: z.boolean().optional().describe('When a winner is clear, switch everyone to it and end the test (default false)'),
  };
  t('list_ab_tests', { description: 'A/B tests with status and the current verdict (who leads, how sure, how many more people are needed).', inputSchema: {} }, wrap(() => abtests.listTests()));
  t('get_ab_test', { description: 'One A/B test: what each version sends and its results (reached, link clicks, replies, buyers, revenue, rates) plus the verdict.', inputSchema: { test_id: z.string().uuid() } },
    wrap((a: any) => abtests.getTest(a.test_id)));
  t('create_ab_test', {
    description: 'Start an A/B test. Either on an automation (versions: the first one is usually {} = what the automation sends now; others change the DM message, the flow, and for comment automations the public replies), or on a split (randomizer) step of a flow (flow_id + node_id; each branch is a version). People keep the version they first got. Link buttons in test messages are counted.',
    inputSchema: {
      automation_id: z.string().uuid().optional(),
      flow_id: z.string().uuid().optional(),
      node_id: z.string().optional().describe('Id of the randomizer step (flow tests)'),
      name: z.string().max(120).optional(),
      versions: z.array(versionShape).max(4).optional().describe('Automation tests: 2 to 4 versions. Flow tests: optional names, one per branch in order.'),
      ...testSettings,
    },
  }, wrap((a: any) => {
    const { versions, ...rest } = a;
    return abtests.createTest({ ...rest, variants: versions });
  }));
  t('update_ab_test', {
    description: 'Change a test\'s name, goal, minimum people, confidence or auto-apply, and versions\' names and shares. What a version sends can only change before anyone got it.',
    inputSchema: { test_id: z.string().uuid(), name: z.string().max(120).optional(), versions: z.array(versionShape.extend({ id: z.string().uuid() })).max(4).optional(), ...testSettings },
  }, wrap((a: any) => {
    const { test_id, versions, ...rest } = a;
    return abtests.updateTest(test_id, { ...rest, variants: versions });
  }));
  t('pause_ab_test', { description: 'Pause (everyone gets the automation\'s own version, or a random branch) or resume a test.', inputSchema: { test_id: z.string().uuid(), paused: z.boolean() } },
    wrap((a: any) => abtests.setStatus(a.test_id, a.paused ? 'paused' : 'running')));
  t('end_ab_test', { description: 'End a test. With version_id, that version becomes what the automation sends (or the only branch of the split step) from now on. Without it nothing changes.', inputSchema: { test_id: z.string().uuid(), version_id: z.string().uuid().optional() } },
    wrap((a: any) => abtests.endTest(a.test_id, { variantId: a.version_id ?? null })));
  t('delete_ab_test', { description: 'Delete a test and its results (the automation or flow stays as it is).', inputSchema: { test_id: z.string().uuid() } },
    wrap(async (a: any) => { await abtests.deleteTest(a.test_id); return { ok: true }; }));

  // ---- Pinterest ----
  const pinAccountRef = z.string().describe('Pinterest account: id from list_pinterest_accounts, Pinterest user id or @username. Optional when the workspace has one account.');
  const pinAcc = async (ref?: string) => pinterest.resolvePinterestAccount(ref ?? null);
  t('list_pinterest_accounts', { description: 'Connected Pinterest accounts. env "sandbox" means Pins are created on Pinterest\'s sandbox (visible only to the owner, used while the Pinterest app has Trial access).', inputSchema: {} },
    wrap(() => pinterest.listPinterestAccounts()));
  t('list_pinterest_boards', { description: 'Boards of a Pinterest account (board_id is needed for schedule_pin; a board name works too).', inputSchema: { account: pinAccountRef.optional(), refresh: z.boolean().optional() } },
    wrap(async (a: any) => pinterest.listBoards((await pinAcc(a.account)).id, { refresh: a.refresh })));
  t('create_pinterest_board', { description: 'Create a board on a Pinterest account.', inputSchema: { account: pinAccountRef.optional(), name: z.string().min(1).max(180), description: z.string().max(500).optional(), privacy: z.enum(['PUBLIC', 'SECRET']).optional() } },
    wrap(async (a: any) => pinterest.createBoard((await pinAcc(a.account)).id, { name: a.name, description: a.description, privacy: a.privacy })));
  t('schedule_pin', {
    description: 'Publish a Pin now or schedule it. Images and videos must be public URLs (upload files in igauto to get one). Pinterest uses vertical 2:3 images best (1000x1500). Pins publish to the real account only when it is a production account; set draft=true to save without publishing.',
    inputSchema: {
      account: pinAccountRef.optional(),
      board: z.string().describe('Board id or board name'),
      create_board_if_missing: z.boolean().optional().describe('Create the board when no board has this name'),
      media_type: z.enum(['image', 'carousel', 'video']),
      media_urls: z.array(z.string().url()).min(1).max(5).describe('1 image or video, or 2 to 5 images for a carousel'),
      cover_image_url: z.string().url().optional().describe('Video cover image (optional)'),
      title: z.string().max(100).optional(),
      description: z.string().max(800).optional(),
      link: z.string().url().optional().describe('Where the Pin leads when tapped'),
      alt_text: z.string().max(500).optional(),
      ai_disclosure: z.array(z.enum(AI_DISCLOSURES)).optional().describe('Pinterest AI labels: AI_MODIFIED for AI-made or AI-edited media, SYNTHETIC_PERFORMER for AI-generated people'),
      keywords: z.array(z.string()).max(20).optional().describe('Target search keywords (kept with the Pin for planning)'),
      scheduled_at: z.string().datetime({ offset: true }).optional().describe('ISO time with offset; omit to publish now'),
      draft: z.boolean().optional(),
    },
  }, wrap(async (a: any) => {
    const acc = await pinAcc(a.account);
    const { account: _x, ...rest } = a;
    return pinterest.createPin({ ...rest, account_id: acc.id, source: 'mcp' });
  }));
  t('list_pins', { description: 'Pins scheduled, published or failed in igauto (newest first). Published ones include their Pinterest link and 30-day stats when synced.', inputSchema: { account: pinAccountRef.optional(), status: z.enum(['draft', 'scheduled', 'publishing', 'published', 'failed', 'cancelled']).optional(), from: z.string().optional(), to: z.string().optional(), limit: z.number().int().min(1).max(500).optional() } },
    wrap(async (a: any) => pinterest.listPins({ accountId: a.account ? (await pinAcc(a.account)).id : undefined, status: a.status, from: a.from, to: a.to, limit: a.limit })));
  t('update_pin', { description: 'Change a draft, scheduled, failed or cancelled Pin (text, board, media, time). draft=false schedules a draft.', inputSchema: { pin_id: z.string().uuid(), board: z.string().optional(), title: z.string().max(100).optional(), description: z.string().max(800).optional(), link: z.string().url().optional(), alt_text: z.string().max(500).optional(), media_urls: z.array(z.string().url()).min(1).max(5).optional(), keywords: z.array(z.string()).max(20).optional(), scheduled_at: z.string().datetime({ offset: true }).optional(), draft: z.boolean().optional() } },
    wrap(async (a: any) => { const { pin_id, ...rest } = a; return pinterest.updatePin(pin_id, rest); }));
  t('cancel_pin', { description: 'Cancel a scheduled Pin or draft (it stays in the list as cancelled).', inputSchema: { pin_id: z.string().uuid() } },
    wrap((a: any) => pinterest.cancelPin(a.pin_id)));
  t('research_pinterest_trends', {
    description: "Live Pinterest Trends: up to 50 top search keywords for a region today, with week/month/year growth in % and a weekly interest series (0-100) for the past year. trend_type growing = fastest rising, monthly/yearly = most searched, seasonal = coming back around now. Uses Pinterest's official Trends API.",
    inputSchema: {
      account: pinAccountRef.optional(),
      region: z.enum(TREND_REGIONS).optional(),
      trend_type: z.enum(TREND_TYPES).optional(),
      interests: z.array(z.enum(TREND_INTERESTS)).optional(),
      genders: z.array(z.enum(TREND_GENDERS)).optional(),
      ages: z.array(z.enum(TREND_AGES)).optional(),
      include_keywords: z.array(z.string()).max(50).optional().describe('Only keywords containing these words'),
      limit: z.number().int().min(1).max(50).optional(),
      include_series: z.boolean().optional().describe('Include the weekly series (longer answer)'),
    },
  }, wrap(async (a: any) => {
    const acc = await pinAcc(a.account);
    const r = await pinTrends.researchTrends({ ...a, account_id: acc.id, account: undefined, include_series: undefined });
    if (!a.include_series) r.keywords = r.keywords.map(({ time_series: _t, ...k }: any) => k);
    return r;
  }));
  t('get_featured_pinterest_trends', { description: 'Pinterest\'s featured trending topics (US, GB+IE or CA) with related searches, as shown on trends.pinterest.com.', inputSchema: { account: pinAccountRef.optional(), region: z.enum(FEATURED_REGIONS).optional(), interest: z.enum(FEATURED_INTERESTS).optional() } },
    wrap(async (a: any) => pinTrends.featuredTopics({ account_id: (await pinAcc(a.account)).id, region: a.region, interest: a.interest })));
  t('list_trend_trackers', { description: 'Saved Pinterest Trends queries that igauto captures every day.', inputSchema: {} }, wrap(() => pinTrends.listTrackers()));
  t('create_trend_tracker', {
    description: 'Save a Pinterest Trends query to capture every day (Pinterest only gives today\'s list, so this builds the history). The first capture runs right away.',
    inputSchema: {
      name: z.string().min(1).max(120), account: pinAccountRef.optional(), region: z.enum(TREND_REGIONS).optional(), trend_type: z.enum(TREND_TYPES).optional(),
      interests: z.array(z.enum(TREND_INTERESTS)).optional(), genders: z.array(z.enum(TREND_GENDERS)).optional(), ages: z.array(z.enum(TREND_AGES)).optional(),
      include_keywords: z.array(z.string()).max(50).optional(), capture_hour: z.number().int().min(0).max(23).optional(), timezone: z.string().optional(),
    },
  }, wrap(async (a: any) => { const { account, ...rest } = a; return pinTrends.createTracker({ ...rest, account_id: (await pinAcc(account)).id }); }));
  t('get_tracked_keywords', {
    description: 'Keywords from a trend tracker\'s latest capture with movement since the previous day (new, up, down), first seen date, days in the list, growth % and rank history. filter: new = entered the list today, climbing = moved up, rising = biggest week-over-week search growth.',
    inputSchema: { tracker: z.string().describe('Tracker id or name'), filter: z.enum(['all', 'new', 'rising', 'climbing']).optional(), days: z.number().int().min(2).max(365).optional(), limit: z.number().int().min(1).max(50).optional() },
  }, wrap(async (a: any) => {
    const tr: any = await pinTrends.resolveTracker(a.tracker);
    const r = await pinTrends.trackerKeywords(tr.id, { filter: a.filter, days: a.days });
    return { ...r, keywords: r.keywords.slice(0, a.limit ?? 50).map(({ time_series: _t, demographics: _d, ...k }: any) => k) };
  }));
  t('capture_trends_now', { description: 'Capture a trend tracker now instead of waiting for its daily time.', inputSchema: { tracker: z.string() } },
    wrap(async (a: any) => pinTrends.captureNow(((await pinTrends.resolveTracker(a.tracker)) as any).id)));
  t('write_pin_copy', {
    description: 'AI Pin writer: drafts Pinterest titles, descriptions, alt text and target keywords, and picks an existing board or suggests new board names. Give keywords (for example from research_pinterest_trends), a Reel script id (list_reel_scripts) or a topic. Uses the workspace AI provider.',
    inputSchema: {
      account: pinAccountRef.optional(), keywords: z.array(z.string()).max(10).optional(), reel_script_id: z.string().uuid().optional(), topic: z.string().max(3000).optional(),
      link: z.string().url().optional(), media_type: z.enum(['image', 'carousel', 'video']).optional(), count: z.number().int().min(1).max(5).optional(),
      notes: z.string().max(2000).optional(), language: z.string().optional(), provider_id: z.string().uuid().optional(), model: z.string().optional(),
    },
  }, wrap(async (a: any) => {
    const acc = await pinterest.resolvePinterestAccount(a.account ?? null).catch(() => null);
    return pinAi.writePinCopy({ ...a, account: undefined, reel_script_id: undefined, account_id: acc?.id ?? null, idea_id: a.reel_script_id ?? null });
  }));
  t('get_pinterest_analytics', { description: 'Pinterest results: impressions, saves, Pin clicks and outbound clicks per day and in total (with the previous period), top Pins and board totals (last 30 days, sum of their Pins), and Pins published from igauto. refresh=true pulls fresh numbers first.', inputSchema: { account: pinAccountRef.optional(), days: z.number().int().min(1).max(365).optional(), refresh: z.boolean().optional() } },
    wrap(async (a: any) => {
      const acc = a.account ? await pinAcc(a.account) : null;
      if (a.refresh) {
        const list = acc ? [acc] : (await pinterest.listPinterestAccounts()).filter((x: any) => x.env === 'production');
        for (const x of list) await pinAnalytics.refreshAnalytics(x.id, { force: true });
      }
      return pinAnalytics.getAnalytics({ accountId: acc?.id, days: a.days });
    }));

  // ---- analytics ----
  t('get_analytics', { description: 'Automation analytics: messages, comments, triggers, clicks, new contacts per day, top automations.', inputSchema: { account: accountRef.optional(), days: z.number().int().min(1).max(365).optional() } },
    wrap(async (a: any) => insights.overview({ accountId: (await acc(a.account))?.id, days: a.days })));

  // ---- TikTok (TikTok API for Business: the account's own posts, comments and insights) ----
  const ttAccountRef = z.string().describe('TikTok account: id from list_tiktok_accounts or @username. Optional when the workspace has one account.');
  const ttAcc = async (ref?: string) => tiktok.resolveTikTokAccount(ref ?? null);
  t('list_tiktok_accounts', { description: 'Connected TikTok accounts with followers, likes, video count, business/advanced-access status and missing permission scopes.', inputSchema: {} },
    wrap(() => tiktok.listTikTokAccounts()));
  t('sync_tiktok_account', { description: 'Refresh a TikTok account profile and counters from TikTok.', inputSchema: { account: ttAccountRef.optional() } },
    wrap(async (a: any) => tiktok.syncTikTokAccount((await ttAcc(a.account)).id)));
  t('get_tiktok_publish_settings', { description: 'What the TikTok account allows when posting right now: privacy_level_options (photo posts need one), whether comments/duets/stitches are turned off in the app, max video length in seconds. Check before schedule_tiktok_post.', inputSchema: { account: ttAccountRef.optional() } },
    wrap(async (a: any) => tiktok.publishSettings((await ttAcc(a.account)).id)));
  t('schedule_tiktok_post', {
    description: 'Publish now or schedule a TikTok video (one MP4/MOV/WebM, 3 s to the account\'s max length, at least 360 px, 23-60 FPS) or photo post (1-35 JPG/WebP photos). Videos are posted PUBLIC (TikTok\'s API for business accounts only publishes public videos; use upload_to_draft to send it to the TikTok inbox instead and finish it in the app). Photo posts need privacy_level. Give media as media_ids (upload_media / create_upload_link / import_media_from_url) or media_urls (igauto media links, Google Drive or Dropbox share links). TikTok downloads the media from igauto, so the igauto media address must be verified in Settings > TikTok app. Limits: about 15 posts a day per account. first_comment is posted by the account right after the post goes public (TikTok\'s API cannot pin it).',
    inputSchema: {
      account: ttAccountRef.optional(),
      post_type: z.enum(['video', 'photo']),
      media_ids: z.array(z.string().uuid()).max(35).optional(),
      media_urls: z.array(z.string()).max(35).optional(),
      caption: z.string().max(4000).optional().describe('Video: up to 2200 characters; photo: up to 4000. #hashtags and @mentions (max 30) allowed.'),
      title: z.string().max(90).optional().describe('Photo posts only'),
      privacy_level: z.enum(ttPosts.PRIVACY_LEVELS).optional().describe('Photo posts: who can see it (must be one of get_tiktok_publish_settings privacy_level_options)'),
      photo_cover_index: z.number().int().min(0).max(34).optional().describe('Photo posts: which photo is the cover (0 = first)'),
      thumbnail_offset_ms: z.number().int().min(0).optional().describe('Video: the frame used as cover, in milliseconds'),
      disable_comment: z.boolean().optional(), disable_duet: z.boolean().optional(), disable_stitch: z.boolean().optional(),
      auto_add_music: z.boolean().optional().describe('Photo posts: let TikTok add music'),
      is_ai_generated: z.boolean().optional().describe('Adds TikTok\'s "Creator labeled as AI-generated" label (can not be removed later)'),
      is_brand_organic: z.boolean().optional().describe('Promotes your own business: TikTok adds a "Promotional content" label'),
      is_branded_content: z.boolean().optional().describe('Paid partnership with a brand: TikTok adds a "Paid partnership" label (can not be private)'),
      upload_to_draft: z.boolean().optional().describe('Send to the TikTok inbox as a draft instead of posting'),
      scheduled_at: z.string().optional().describe('ISO time with offset, e.g. 2027-01-05T19:00:00+03:00. Omit to publish now.'),
      first_comment: z.string().max(ttPosts.TT_COMMENT_MAX).optional(),
    },
  }, wrap(async (a: any) => {
    const acc = await ttAcc(a.account);
    const { account: _x, ...rest } = a;
    return ttPosts.createTikTokPost({ ...rest, account_id: acc.id, source: 'mcp' });
  }));
  t('list_tiktok_posts', { description: 'TikTok posts scheduled, processing, published or failed in igauto (newest first), with the TikTok link once public and the first comment status.', inputSchema: { account: ttAccountRef.optional(), status: z.enum(ttPosts.TIKTOK_POST_STATUSES).optional(), from: z.string().optional(), to: z.string().optional(), limit: z.number().int().min(1).max(500).optional() } },
    wrap(async (a: any) => ttPosts.listTikTokPosts({ accountId: a.account ? (await ttAcc(a.account)).id : undefined, status: a.status, from: a.from, to: a.to, limit: a.limit })));
  t('update_tiktok_post', { description: 'Change a scheduled TikTok post (caption, time, labels, settings, first comment).', inputSchema: { post_id: z.string().uuid(), caption: z.string().max(4000).optional(), title: z.string().max(90).optional(), privacy_level: z.enum(ttPosts.PRIVACY_LEVELS).optional(), scheduled_at: z.string().optional(), disable_comment: z.boolean().optional(), disable_duet: z.boolean().optional(), disable_stitch: z.boolean().optional(), is_ai_generated: z.boolean().optional(), is_brand_organic: z.boolean().optional(), is_branded_content: z.boolean().optional(), first_comment: z.string().max(ttPosts.TT_COMMENT_MAX).optional() } },
    wrap(async (a: any) => { const { post_id, ...rest } = a; return ttPosts.updateTikTokPost(post_id, rest); }));
  t('cancel_tiktok_post', { description: 'Cancel a scheduled TikTok post.', inputSchema: { post_id: z.string().uuid() } },
    wrap((a: any) => ttPosts.cancelTikTokPost(a.post_id)));
  t('set_tiktok_first_comment', { description: 'Set, change or remove (empty text) the first comment of a scheduled TikTok post, or add it to a published one that has none yet.', inputSchema: { post_id: z.string().uuid(), text: z.string().max(ttPosts.TT_COMMENT_MAX) } },
    wrap((a: any) => ttPosts.setTikTokFirstComment(a.post_id, a.text || null)));
  t('get_tiktok_account_insights', { description: 'TikTok account insights for up to 60 days: daily and total video views, unique viewers, profile views, likes, comments, shares, new and lost followers, bio link clicks, busiest follower hours, and audience by age, gender, country and city (100+ followers). TikTok reports these 24-48 hours late.', inputSchema: { account: ttAccountRef.optional(), days: z.number().int().min(1).max(60).optional(), refresh: z.boolean().optional().describe('read TikTok now instead of the last sync (at most every 10 minutes)') } },
    wrap(async (a: any) => ttInsights.accountInsights((await ttAcc(a.account)).id, { days: a.days, refresh: a.refresh })));
  t('list_tiktok_video_insights', { description: 'The account\'s TikTok posts with views, reach, likes, comments, shares, saves, average watch time, full-watch rate, new followers, and rates (like/comment/share/save per view, engagement, follows per 1000 views, views per hour, share of the video watched). 24-48 hours behind.', inputSchema: { account: ttAccountRef.optional(), limit: z.number().int().min(1).max(100).optional(), sort: z.enum(['recent', 'views', 'likes', 'shares', 'watch']).optional(), refresh: z.boolean().optional() } },
    wrap(async (a: any) => ttInsights.listVideoInsights((await ttAcc(a.account)).id, { limit: a.limit, sort: a.sort, refresh: a.refresh })));
  t('get_tiktok_video_insights', { description: 'Every metric TikTok gives for one post: views, reach, watch time, full-watch rate, retention curve, where views came from (For You, Follow, profile, search, sound, hashtag), audience countries/genders/cities, new followers, plus igauto\'s views-over-time snapshots.', inputSchema: { account: ttAccountRef.optional(), item_id: z.string().regex(/^\d{5,25}$/).describe('TikTok post id'), refresh: z.boolean().optional() } },
    wrap(async (a: any) => ttInsights.videoInsights((await ttAcc(a.account)).id, a.item_id, { refresh: a.refresh })));
  t('list_tiktok_comments', { description: 'Recent comments on the account\'s TikTok posts that igauto has seen (newest first), with whether they were answered. Give item_id and fetch=true to read a post\'s comments from TikTok now.', inputSchema: { account: ttAccountRef.optional(), item_id: z.string().optional(), fetch: z.boolean().optional(), unanswered: z.boolean().optional(), limit: z.number().int().min(1).max(300).optional() } },
    wrap(async (a: any) => {
      const acc = await ttAcc(a.account);
      if (a.fetch) {
        if (!a.item_id) throw new Error('Give item_id to fetch comments from TikTok');
        return ttComments.fetchVideoComments(acc.id, a.item_id, { limit: a.limit });
      }
      return ttComments.listRecentComments({ accountId: acc.id, videoId: a.item_id, limit: a.limit, unanswered: a.unanswered });
    }));
  t('reply_to_tiktok_comment', { description: 'Reply publicly to a comment on the account\'s TikTok post (up to 1200 characters). Vary the wording: TikTok hides repeated identical replies as spam.', inputSchema: { account: ttAccountRef.optional(), comment_id: z.string(), text: z.string().min(1).max(1200), item_id: z.string().optional().describe('Post id (needed when igauto has not seen the comment yet)') } },
    wrap(async (a: any) => ttComments.replyToComment((await ttAcc(a.account)).id, a.comment_id, a.text, a.item_id)));
  t('moderate_tiktok_comment', { description: 'Hide, unhide, like or unlike a comment on the account\'s TikTok post, or delete one of the account\'s own comments (TikTok does not allow deleting other people\'s comments; hide them).', inputSchema: { account: ttAccountRef.optional(), comment_id: z.string(), action: z.enum(['hide', 'unhide', 'like', 'unlike', 'delete']), item_id: z.string().optional() } },
    wrap(async (a: any) => ttComments.moderateComment((await ttAcc(a.account)).id, a.comment_id, a.action, a.item_id)));
  t('list_tiktok_auto_replies', { description: 'TikTok comment auto-replies (keyword -> public reply), with how often each fired.', inputSchema: { account: ttAccountRef.optional() } },
    wrap(async (a: any) => ttComments.listAutomations(a.account ? (await ttAcc(a.account)).id : undefined)));
  t('create_tiktok_auto_reply', { description: 'Reply automatically, in public, to new comments on TikTok posts that match keywords (or any comment). igauto picks one of the replies at random each time (give several: TikTok hides identical replies as spam). {username} and {name} are filled in. Only comments made after the auto-reply is created get a reply, once per person by default. TikTok has no API to DM commenters, so there is no comment-to-DM.', inputSchema: { name: z.string().min(1).max(80), account: ttAccountRef.optional().describe('Leave out for all TikTok accounts of the workspace'), match_type: z.enum(['contains', 'exact', 'any']).optional(), keywords: z.array(z.string()).max(30).optional(), item_ids: z.array(z.string()).max(50).optional().describe('Only these posts (default: every post)'), replies: z.array(z.string().min(1).max(1200)).min(1).max(10), like_comment: z.boolean().optional(), hide_comment: z.boolean().optional(), once_per_user: z.boolean().optional(), active: z.boolean().optional() } },
    wrap(async (a: any) => {
      const { account, item_ids, ...rest } = a;
      return ttComments.createAutomation({ ...rest, video_ids: item_ids, account_id: account ? (await ttAcc(account)).id : null });
    }));
  t('update_tiktok_auto_reply', { description: 'Change or pause (active=false) a TikTok comment auto-reply.', inputSchema: { id: z.string().uuid(), name: z.string().max(80).optional(), match_type: z.enum(['contains', 'exact', 'any']).optional(), keywords: z.array(z.string()).max(30).optional(), item_ids: z.array(z.string()).max(50).optional(), replies: z.array(z.string().min(1).max(1200)).min(1).max(10).optional(), like_comment: z.boolean().optional(), hide_comment: z.boolean().optional(), once_per_user: z.boolean().optional(), active: z.boolean().optional() } },
    wrap(async (a: any) => { const { id, item_ids, ...rest } = a; return ttComments.updateAutomation(id, { ...rest, ...(item_ids ? { video_ids: item_ids } : {}) }); }));
  t('delete_tiktok_auto_reply', { description: 'Delete a TikTok comment auto-reply.', inputSchema: { id: z.string().uuid() } },
    wrap((a: any) => ttComments.deleteAutomation(a.id)));

  // ---- YouTube ----
  const ytChannelRef = z.string().describe('YouTube channel: id from list_youtube_channels, UC... channel id, @handle or title. Optional when the workspace has one channel.');
  const ytCh = async (ref?: string) => yt.resolveChannel(ref ?? null);
  const ytVideoId = z.string().regex(/^[A-Za-z0-9_-]{11}$/).describe('YouTube video id (11 characters, from the video link)');
  t('list_youtube_channels', { description: 'Connected YouTube channels with subscribers, views, video count, login status and missing permissions.', inputSchema: {} },
    wrap(() => yt.listChannels()));
  t('sync_youtube_channel', { description: 'Refresh a YouTube channel (profile, counters, video list, analytics) from YouTube.', inputSchema: { channel: ytChannelRef.optional() } },
    wrap(async (a: any) => yt.syncChannel((await ytCh(a.channel)).id)));
  t('get_youtube_quota', { description: 'How much of the Google Cloud project\'s daily YouTube API quota igauto used today (uploads: 100 a day; searches: 100 a day; everything else shares 10,000 units: reading costs 1, a reply/moderation/thumbnail/update 50). Resets at midnight Pacific.', inputSchema: {} },
    wrap(() => yt.quotaSummary()));
  t('list_youtube_playlists', { description: 'The channel\'s playlists (id, title, visibility), for schedule_youtube_video playlist_id.', inputSchema: { channel: ytChannelRef.optional() } },
    wrap(async (a: any) => yt.listPlaylists((await ytCh(a.channel)).id)));
  t('list_youtube_categories', { description: 'YouTube video categories that can be chosen for uploads (id + name) in a region.', inputSchema: { region: z.string().length(2).optional().describe('Two-letter country code, default US') } },
    wrap((a: any) => yt.listCategories(a.region ?? 'US')));
  t('schedule_youtube_video', {
    description: 'Upload a video (or Short) to a connected YouTube channel, now or scheduled. With scheduled_at, igauto uploads it right away as private and YouTube makes it PUBLIC at that time (YouTube scheduling always goes public). Without scheduled_at it is posted now with the chosen privacy (public, unlisted or private). Give the video as media_ids (upload_media / create_upload_link / import_media_from_url) or media_urls (igauto media links, Google Drive or Dropbox share links). Shorts: YouTube treats vertical or square videos up to 3 minutes as Shorts automatically; format "short" only checks that and gives /shorts/ links. made_for_kids is required (YouTube/COPPA: is the video made for children?). is_ai_generated sets YouTube\'s "altered or synthetic content" label. thumbnail (JPG/PNG, 1280x720 best, media id or link) needs a verified channel. first_comment is posted by the channel when the video goes live (YouTube\'s API can not pin it). Uses 1 of the 100 daily uploads.',
    inputSchema: {
      channel: ytChannelRef.optional(),
      media_ids: z.array(z.string().uuid()).max(1).optional(),
      media_urls: z.array(z.string()).max(1).optional(),
      title: z.string().min(1).max(100),
      description: z.string().max(5000).optional(),
      tags: z.array(z.string()).max(60).optional().describe('Up to 500 characters in total'),
      category_id: z.string().optional().describe('From list_youtube_categories (default 22, People & Blogs)'),
      default_language: z.string().optional().describe('Language of title/description, e.g. en, hi'),
      privacy: z.enum(ytPosts.PRIVACIES).optional().describe('For posting now (default public). Scheduled videos always go public.'),
      made_for_kids: z.boolean().describe('Is this video made for kids? (required by YouTube)'),
      is_ai_generated: z.boolean().optional().describe('Altered or synthetic content that looks real (YouTube label)'),
      paid_promotion: z.boolean().optional().describe('Contains paid product placement, sponsorship or endorsement'),
      format: z.enum(['short', 'video', 'auto']).optional(),
      thumbnail: z.string().optional().describe('Custom thumbnail: media id or link (JPG/PNG)'),
      playlist_id: z.string().optional().describe('Add to this playlist (list_youtube_playlists)'),
      notify_subscribers: z.boolean().optional().describe('Default true'),
      embeddable: z.boolean().optional(), public_stats: z.boolean().optional(), license: z.enum(['youtube', 'creativeCommon']).optional(),
      scheduled_at: z.string().optional().describe('ISO time with offset, e.g. 2027-01-05T19:00:00+03:00. Omit to post now.'),
      first_comment: z.string().max(ytPosts.YT_COMMENT_MAX).optional(),
    },
  }, wrap(async (a: any) => {
    const ch = await ytCh(a.channel);
    const { channel: _c, ...rest } = a;
    return ytPosts.createYouTubePost({ ...rest, channel_id: ch.id, source: 'mcp' });
  }));
  t('list_youtube_posts', { description: 'YouTube uploads made through igauto (newest first): scheduled (waiting to upload), uploading, waiting (uploaded, scheduled on YouTube), published, failed, cancelled; with the video link, thumbnail/playlist/first comment status and YouTube\'s processing status.', inputSchema: { channel: ytChannelRef.optional(), status: z.enum(ytPosts.YT_POST_STATUSES).optional(), from: z.string().optional(), to: z.string().optional(), limit: z.number().int().min(1).max(500).optional() } },
    wrap(async (a: any) => ytPosts.listYouTubePosts({ channelId: a.channel ? (await ytCh(a.channel)).id : undefined, status: a.status, from: a.from, to: a.to, limit: a.limit })));
  t('update_youtube_post', { description: 'Change a YouTube post: title, description, tags, category, labels, first comment, or the time of a scheduled one. On a video already uploaded igauto updates it on YouTube (50 quota units).', inputSchema: { post_id: z.string().uuid(), title: z.string().max(100).optional(), description: z.string().max(5000).optional(), tags: z.array(z.string()).max(60).optional(), category_id: z.string().optional(), privacy: z.enum(ytPosts.PRIVACIES).optional(), made_for_kids: z.boolean().optional(), is_ai_generated: z.boolean().optional(), paid_promotion: z.boolean().optional(), scheduled_at: z.string().optional(), first_comment: z.string().max(ytPosts.YT_COMMENT_MAX).optional() } },
    wrap(async (a: any) => { const { post_id, ...rest } = a; return ytPosts.updateYouTubePost(post_id, rest); }));
  t('cancel_youtube_post', { description: 'Cancel a scheduled YouTube post. If the video is already uploaded and waiting on YouTube, the schedule is removed and it stays on the channel as private.', inputSchema: { post_id: z.string().uuid() } },
    wrap((a: any) => ytPosts.cancelYouTubePost(a.post_id)));
  t('retry_youtube_post', { description: 'Try a failed or cancelled YouTube post again (an upload that broke off continues where it stopped).', inputSchema: { post_id: z.string().uuid(), scheduled_at: z.string().optional() } },
    wrap((a: any) => ytPosts.retryYouTubePost(a.post_id, a.scheduled_at)));
  t('delete_youtube_post', { description: 'Remove a YouTube post from igauto. With from_youtube=true the video is also DELETED FROM YOUTUBE permanently (views, comments and all); only do that when the owner asked for it.', inputSchema: { post_id: z.string().uuid(), from_youtube: z.boolean().optional() } },
    wrap((a: any) => ytPosts.deleteYouTubePost(a.post_id, { fromYouTube: !!a.from_youtube })));
  t('set_youtube_first_comment', { description: 'Set, change or remove (empty text) the first comment of a YouTube post; on a published video without one it is posted now.', inputSchema: { post_id: z.string().uuid(), text: z.string().max(ytPosts.YT_COMMENT_MAX) } },
    wrap((a: any) => ytPosts.setYouTubeFirstComment(a.post_id, a.text || null)));
  t('get_youtube_channel_insights', { description: 'YouTube channel analytics per day and in total (up to 365 days): views, engaged views, watch hours, average view duration and percentage, subscribers gained/lost, likes, comments, shares, playlist adds, views split by Shorts / videos / live, plus audience of the last 28 days (age and gender, countries, traffic sources, subscribed vs not, thumbnail impressions and click rate when available). Analytics are 48-72 hours behind.', inputSchema: { channel: ytChannelRef.optional(), days: z.number().int().min(1).max(365).optional(), refresh: z.boolean().optional().describe('read YouTube now instead of the last sync') } },
    wrap(async (a: any) => ytInsights.channelInsights((await ytCh(a.channel)).id, { days: a.days, refresh: a.refresh })));
  t('list_youtube_video_insights', { description: 'The channel\'s videos with live views, likes, comments and lifetime analytics (engaged views, watch minutes, average view duration, average percentage watched, subscribers gained, shares), whether it is a Short, and rates (like/comment/share %, subscribers per 1000 views, views per hour).', inputSchema: { channel: ytChannelRef.optional(), type: z.enum(['all', 'shorts', 'videos', 'live']).optional(), sort: z.enum(['recent', 'views', 'likes', 'watch', 'retention', 'subscribers']).optional(), limit: z.number().int().min(1).max(200).optional(), refresh: z.boolean().optional() } },
    wrap(async (a: any) => ytInsights.listVideoInsights((await ytCh(a.channel)).id, { type: a.type, sort: a.sort, limit: a.limit, refresh: a.refresh })));
  t('get_youtube_video_insights', { description: 'Every metric YouTube gives for one of the channel\'s videos: totals, audience retention curve (share of viewers still watching at each point, and compared with similar videos), traffic sources (Shorts feed, browse, search, suggested, external ...), countries, age and gender, subscribed vs not, daily views, thumbnail reach when available, and igauto\'s views-over-time snapshots.', inputSchema: { channel: ytChannelRef.optional(), video_id: ytVideoId, refresh: z.boolean().optional() } },
    wrap(async (a: any) => ytInsights.videoInsights((await ytCh(a.channel)).id, a.video_id, { refresh: a.refresh })));
  t('list_youtube_comments', { description: 'Comments on the channel\'s videos that igauto has seen (newest first, checked every 10 minutes), with whether they were answered and their moderation state (published, heldForReview, rejected). moderation="heldForReview" lists comments YouTube held. Give video_id and fetch=true to read a video\'s comments from YouTube now; check=true reads the channel\'s newest comments now.', inputSchema: { channel: ytChannelRef.optional(), video_id: ytVideoId.optional(), fetch: z.boolean().optional(), check: z.boolean().optional(), held: z.boolean().optional().describe('with fetch: read the held-for-review comments'), moderation: z.enum(['published', 'heldForReview', 'rejected']).optional(), unanswered: z.boolean().optional(), limit: z.number().int().min(1).max(500).optional() } },
    wrap(async (a: any) => {
      const ch = await ytCh(a.channel);
      if (a.fetch) {
        if (!a.video_id) throw new Error('Give video_id to fetch comments from YouTube');
        return ytComments.fetchVideoComments(ch.id, a.video_id, { limit: a.limit, held: a.held });
      }
      if (a.check) await ytComments.checkCommentsNow(ch.id);
      return ytComments.listRecentComments({ channelId: ch.id, videoId: a.video_id, limit: a.limit, unanswered: a.unanswered, moderation: a.moderation });
    }));
  t('reply_to_youtube_comment', { description: 'Reply publicly, as the channel, to a comment on its video (50 quota units). Vary the wording: YouTube may hold repeated identical replies as spam.', inputSchema: { channel: ytChannelRef.optional(), comment_id: z.string(), text: z.string().min(1).max(ytComments.YT_REPLY_MAX) } },
    wrap(async (a: any) => ytComments.replyToComment((await ytCh(a.channel)).id, a.comment_id, a.text)));
  t('comment_on_youtube_video', { description: 'Post a new top-level comment, as the channel, on one of its videos (public; YouTube\'s API can not pin it).', inputSchema: { channel: ytChannelRef.optional(), video_id: ytVideoId, text: z.string().min(1).max(ytComments.YT_REPLY_MAX) } },
    wrap(async (a: any) => ytComments.commentOnVideo((await ytCh(a.channel)).id, a.video_id, a.text)));
  t('moderate_youtube_comment', { description: 'Moderate a comment on the channel\'s video: approve (make public, e.g. a held comment), hold (for review), hide (remove from the video), hide_and_ban (hide and hide the author on the channel from now on), or delete one of the channel\'s own comments.', inputSchema: { channel: ytChannelRef.optional(), comment_id: z.string(), action: z.enum(ytComments.MODERATION_ACTIONS) } },
    wrap(async (a: any) => ytComments.moderateComment((await ytCh(a.channel)).id, a.comment_id, a.action)));
  t('list_youtube_auto_replies', { description: 'YouTube comment auto-replies and auto-moderation rules, with how often each fired.', inputSchema: { channel: ytChannelRef.optional() } },
    wrap(async (a: any) => ytComments.listAutomations(a.channel ? (await ytCh(a.channel)).id : undefined)));
  t('create_youtube_auto_reply', { description: 'Act automatically on new comments on the channel\'s videos that match keywords (or any comment): reply publicly (one of the replies at random; {name} is filled in) and/or moderate (hold for review, hide, hide and ban). YouTube has no DMs, so the reply is public. Only comments made after the rule is created are handled, once per person by default. Each reply or moderation costs 50 quota units; rules stop for the day at the daily budget (Settings > YouTube app).', inputSchema: { name: z.string().min(1).max(80), channel: ytChannelRef.optional().describe('Leave out for all channels of the workspace'), match_type: z.enum(['contains', 'exact', 'any']).optional(), keywords: z.array(z.string()).max(30).optional(), video_ids: z.array(ytVideoId).max(50).optional().describe('Only these videos (default: every video)'), replies: z.array(z.string().min(1).max(ytComments.YT_REPLY_MAX)).max(10).optional(), moderation: z.enum(['none', 'hold', 'hide', 'hide_and_ban']).optional(), once_per_user: z.boolean().optional(), active: z.boolean().optional() } },
    wrap(async (a: any) => {
      const { channel, ...rest } = a;
      return ytComments.createAutomation({ ...rest, channel_id: channel ? (await ytCh(channel)).id : null });
    }));
  t('update_youtube_auto_reply', { description: 'Change or pause (active=false) a YouTube comment auto-reply.', inputSchema: { id: z.string().uuid(), name: z.string().max(80).optional(), match_type: z.enum(['contains', 'exact', 'any']).optional(), keywords: z.array(z.string()).max(30).optional(), video_ids: z.array(ytVideoId).max(50).optional(), replies: z.array(z.string().min(1).max(ytComments.YT_REPLY_MAX)).max(10).optional(), moderation: z.enum(['none', 'hold', 'hide', 'hide_and_ban']).optional(), once_per_user: z.boolean().optional(), active: z.boolean().optional() } },
    wrap(async (a: any) => { const { id, ...rest } = a; return ytComments.updateAutomation(id, rest); }));
  t('delete_youtube_auto_reply', { description: 'Delete a YouTube comment auto-reply.', inputSchema: { id: z.string().uuid() } },
    wrap((a: any) => ytComments.deleteAutomation(a.id)));

  return server;
}

async function authorize(req: FastifyRequest, reply: FastifyReply): Promise<{ id: string; workspace_id: string } | null> {
  const auth = String(req.headers.authorization ?? '');
  const headerKey = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : undefined;
  const key = await verifyApiKey(headerKey ?? String(req.headers['x-api-key'] ?? ''));
  if (!key) {
    reply.code(401).header('WWW-Authenticate', 'Bearer').send({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: pass your igauto API key as "Authorization: Bearer iga_..."' }, id: null });
    return null;
  }
  return key;
}

export async function mcpRoutes(app: FastifyInstance) {
  // 16 MB: upload_media carries up to 8 MB of file data as base64 (about 10.7 MB)
  app.post('/mcp', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const key = await authorize(req, reply);
    if (!key) return;
    const server = buildMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      // Tools act only inside the API key's workspace
      await runWithContext({ workspaceId: key.workspace_id, agency: false, apiKeyId: key.id, role: 'api' }, () => transport.handleRequest(req.raw, reply.raw, req.body));
    } catch (err) {
      logger.error({ err }, 'mcp request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
      }
    }
  });
  const notAllowed = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!(await authorize(req, reply))) return;
    reply.code(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server: use POST)' }, id: null });
  };
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}
