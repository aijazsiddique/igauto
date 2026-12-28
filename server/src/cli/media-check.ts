/**
 * Live check of media import for a test server. For each URL in MEDIA_CHECK_URLS (space separated) it imports the file
 * the same way import_media_from_url does (Google Drive / Dropbox / public URL), waits for the app's worker to check and
 * convert it, and prints the result. With MEDIA_CHECK_ACCOUNT (an @username) it then asks Instagram to create a media
 * container from igauto's URL and waits for Instagram's processing status. It NEVER publishes: containers that are
 * not published expire on their own after 24 hours. Prints no tokens.
 *   MEDIA_CHECK_URLS="https://drive.google.com/file/d/…/view" MEDIA_CHECK_ACCOUNT=@name node dist/server/cli/media-check.js
 */
import { sql, closeDb } from '../db.js';
import { migrate } from '../migrate.js';
import { mainWorkspaceId, runWithContext } from '../context.js';
import { clientFor, resolveAccount } from '../services/accounts.js';
import { present, startImport, getMediaRow } from '../services/postMedia.js';
import { checkForPost } from '../services/mediaPrep.js';

const log = (m: string) => console.log(`[media-check] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await migrate();
  const urls = (process.env.MEDIA_CHECK_URLS ?? '').split(/\s+/).filter(Boolean);
  const accountRef = (process.env.MEDIA_CHECK_ACCOUNT ?? '').trim();
  const ws = await mainWorkspaceId();
  await runWithContext({ workspaceId: ws, agency: true, role: 'owner' }, async () => {
    const account = accountRef ? await resolveAccount(accountRef) : null;
    for (const url of urls) {
      log(`import ${url.replace(/([?&](rlkey|key|token)=)[^&]+/g, '$1…')}`);
      let row;
      try {
        row = await startImport(url);
      } catch (err) {
        log(`refused at once: ${(err as Error).message}`);
        continue;
      }
      const t0 = Date.now();
      while ((row.status === 'downloading' || row.status === 'processing') && Date.now() - t0 < 10 * 60_000) {
        await sleep(2000);
        row = await getMediaRow(row.id);
      }
      const p = present(row);
      log(`status ${p.status} after ${Math.round((Date.now() - t0) / 1000)}s: ${JSON.stringify({ id: p.id, filename: p.filename, mime: p.mime, size_mb: p.size_mb, width: p.width, height: p.height, duration_s: p.duration_s, changes: p.changes, warnings: p.warnings, fits: p.fits, error: p.error, url: p.url })}`);
      if (p.status !== 'ready' || !account) continue;
      const kind = p.mime.startsWith('video/') ? 'reel' : 'image';
      const errs = checkForPost(row.probe, row.mime, kind);
      if (errs.length) {
        log(`not tried on Instagram (${kind}): ${errs.join('; ')}`);
        continue;
      }
      // Container only, never published
      const c = clientFor(account);
      try {
        const params: any = kind === 'reel' ? { media_type: 'REELS', video_url: p.url, share_to_feed: false } : { image_url: p.url };
        const { id } = await c.createContainer(params);
        log(`Instagram container created for @${account.username} (${kind}), not published; waiting for processing`);
        let st: any = {};
        for (let i = 0; i < 60; i++) {
          st = await c.containerStatus(id);
          if (st.status_code !== 'IN_PROGRESS') break;
          await sleep(5000);
        }
        log(`Instagram processing: ${st.status_code} ${st.status ?? ''}`.trim());
      } catch (err) {
        log(`Instagram container error: ${(err as Error).message}`);
      }
    }
  });
}

main()
  .catch((err) => {
    console.error('[media-check] failed:', err?.message ?? err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
