/**
 * A small fake of the Apify API (actor runs + datasets) for tests. Records every run input in `runs`.
 */
import http from 'node:http';

export interface MockApify {
  url: string;
  runs: { actor: string; input: any; query: Record<string, string> }[];
  state: {
    /** profile search results by search term */
    search: Record<string, any[]>;
    /** posts under a hashtag */
    hashtag: Record<string, any[]>;
    /** profile details by username (includes latestPosts) */
    profiles: Record<string, any>;
    /** extra posts by username for resultsType posts */
    posts: Record<string, any[]>;
    costPerRun: number;
    token: string;
    /** TikTok actor (clockworks~tiktok-scraper): video items by search query, by hashtag and by profile username */
    tiktok: { search: Record<string, any[]>; hashtag: Record<string, any[]>; profiles: Record<string, any[]> };
  };
  close(): Promise<void>;
}

export async function startMockApify(): Promise<MockApify> {
  const runs: MockApify['runs'] = [];
  const state: MockApify['state'] = { search: {}, hashtag: {}, profiles: {}, posts: {}, costPerRun: 0.05, token: 'apify_api_testtoken1234567890abcdef', tiktok: { search: {}, hashtag: {}, profiles: {} } };
  const datasets = new Map<string, any[]>();
  const runObjs = new Map<string, any>();

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${state.token}`) return json(401, { error: { type: 'token-not-valid', message: 'Authentication token is not valid.' } });
    const p = u.pathname;
    if (p === '/v2/users/me') return json(200, { data: { username: 'aijaz-test', plan: { id: 'FREE' } } });
    let m = p.match(/^\/v2\/acts\/([^/]+)\/runs$/);
    if (m && req.method === 'POST') {
      const input = raw ? JSON.parse(raw) : {};
      const query = Object.fromEntries(u.searchParams);
      runs.push({ actor: decodeURIComponent(m[1]!), input, query });
      const items: any[] = [];
      const maxItems = Number(query.maxItems ?? 1000);
      if (decodeURIComponent(m[1]!).includes('tiktok')) {
        const per = input.resultsPerPage ?? 1;
        for (const q of input.searchQueries ?? []) items.push(...(state.tiktok.search[q] ?? []).slice(0, per));
        for (const h of input.hashtags ?? []) items.push(...(state.tiktok.hashtag[h] ?? []).slice(0, per));
        for (const u of input.profiles ?? []) {
          const vids = state.tiktok.profiles[String(u).toLowerCase()];
          if (vids) items.push(...vids.slice(0, per));
          else items.push({ input: u, error: 'not_found' });
        }
      }
      if (input.search && input.searchType === 'user') items.push(...(state.search[input.search] ?? []).slice(0, input.searchLimit ?? 50));
      for (const url of input.directUrls ?? []) {
        const tag = String(url).match(/explore\/tags\/([^/]+)/)?.[1];
        if (tag) {
          items.push(...(state.hashtag[tag] ?? []).slice(0, input.resultsLimit ?? 50));
          continue;
        }
        const user = String(url).match(/instagram\.com\/([^/]+)\/?$/)?.[1]?.toLowerCase() ?? '';
        if (input.resultsType === 'details') {
          const prof = state.profiles[user];
          items.push(prof ?? { url, inputUrl: url, error: 'not_found', errorDescription: 'Page not found' });
        } else if (input.resultsType === 'posts') {
          const prof = state.profiles[user];
          const posts = [...(prof?.latestPosts ?? []), ...(state.posts[user] ?? [])].map((x) => ({ ...x, ownerUsername: user }));
          items.push(...posts.slice(0, input.resultsLimit ?? 12));
        }
      }
      const runId = `run_${runs.length}`;
      const dsId = `ds_${runs.length}`;
      datasets.set(dsId, items.slice(0, maxItems));
      const run = { id: runId, status: 'RUNNING', defaultDatasetId: dsId, usageTotalUsd: state.costPerRun };
      runObjs.set(runId, run);
      return json(201, { data: run });
    }
    m = p.match(/^\/v2\/actor-runs\/([^/]+)$/);
    if (m) {
      const run = runObjs.get(m[1]!);
      if (!run) return json(404, { error: { message: 'run not found' } });
      run.status = 'SUCCEEDED';
      return json(200, { data: run });
    }
    m = p.match(/^\/v2\/datasets\/([^/]+)\/items$/);
    if (m) return json(200, datasets.get(m[1]!) ?? []);
    return json(404, { error: { message: `mock apify: no route ${req.method} ${p}` } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as any;
  return { url: `http://127.0.0.1:${addr.port}`, runs, state, close: () => new Promise((r) => server.close(() => r())) };
}
