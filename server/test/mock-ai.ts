/**
 * A fake OpenAI-style and Anthropic-style API for tests and local browser testing.
 * - POST /v1/chat/completions, GET /v1/models          (OpenAI, OpenRouter, compatible)
 * - POST /anthropic/v1/messages, GET /anthropic/v1/models (Anthropic, compatible)
 * The answer comes from `state.answer(lastUserMessage, system)`; calls are recorded.
 * Run standalone: npx tsx server/test/mock-ai.ts 4300
 */
import http from 'node:http';

export interface MockAiCall {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

export interface MockAi {
  url: string;
  calls: MockAiCall[];
  state: { answer: (user: string, system: string) => string; failNext?: { status: number; message: string } };
  close(): Promise<void>;
}

/** Default behaviour: answers like the igauto assistant would, from the knowledge in the system prompt. */
export function defaultAnswer(user: string, system: string): string {
  if (system.includes('connection test')) return 'OK';
  if (system.includes('Reel scripts')) {
    return '```json\n' + JSON.stringify({
      title: 'The 50/50 money talk',
      why_it_worked: 'It names a fight every couple has and promises a fair fix.',
      hooks: ['Splitting bills 50/50 is not fair. Here is why.', 'We stopped fighting about money with one rule', 'Do you split by income?', 'The fairest way to split rent', 'Stop splitting everything in half'],
      script: { length_seconds: 25, beats: [{ time: '0-3s', visual: 'Two coffee cups on a table', on_screen_text: '50/50 is not fair', voiceover: '' }, { time: '3-15s', visual: 'Calculator on screen', on_screen_text: 'Split by income instead', voiceover: 'If one of you earns more...' }] },
      caption: 'Do you split 50/50 or by income? Comment SPLIT for our free template.',
      hashtags: ['#couplesfinance', 'budgeting', 'moneytips'],
      cta: 'Comment SPLIT',
    }) + '\n```';
  }
  const u = user.toLowerCase();
  if (u.includes('price') || u.includes('how much')) {
    const m = system.match(/price[^\n]*?(\$\d+)/i);
    return JSON.stringify({ reply: `It costs ${m?.[1] ?? 'see the link'}. Want the link?`, handoff: false, reason: '' });
  }
  if (u.includes('refund')) return JSON.stringify({ reply: '', handoff: true, reason: 'Refund request' });
  return JSON.stringify({ reply: 'Thanks for your message! Ask me about our planner.', handoff: false, reason: '' });
}

export async function startMockAi(port = 0): Promise<MockAi> {
  const calls: MockAiCall[] = [];
  const state: MockAi['state'] = { answer: defaultAnswer };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}
    const path = (req.url ?? '/').split('?')[0]!;
    calls.push({ path, headers: req.headers, body });
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (state.failNext) {
      const f = state.failNext;
      state.failNext = undefined;
      return json(f.status, { error: { message: f.message } });
    }
    if (path === '/v1/models') {
      if (req.headers.authorization !== 'Bearer sk-test') return json(401, { error: { message: 'Incorrect API key' } });
      return json(200, { data: [{ id: 'gpt-test-mini' }, { id: 'gpt-test' }] });
    }
    if (path === '/v1/chat/completions') {
      if (req.headers.authorization !== 'Bearer sk-test') return json(401, { error: { message: 'Incorrect API key' } });
      const system = body.messages?.find((m: any) => m.role === 'system')?.content ?? '';
      const user = [...(body.messages ?? [])].reverse().find((m: any) => m.role === 'user')?.content ?? '';
      return json(200, { model: body.model, choices: [{ message: { role: 'assistant', content: state.answer(user, system) }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 30 } });
    }
    if (path === '/anthropic/v1/models') {
      if (req.headers['x-api-key'] !== 'sk-ant-test') return json(401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      return json(200, { data: [{ id: 'claude-test-1', display_name: 'Claude Test' }] });
    }
    if (path === '/anthropic/v1/messages') {
      if (req.headers['x-api-key'] !== 'sk-ant-test' || req.headers['anthropic-version'] !== '2023-06-01') return json(401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      if (!body.max_tokens) return json(400, { error: { type: 'invalid_request_error', message: 'max_tokens: Field required' } });
      if ((body.messages ?? []).some((m: any, i: number, a: any[]) => i > 0 && a[i - 1].role === m.role)) return json(400, { error: { message: 'roles must alternate' } });
      const user = [...(body.messages ?? [])].reverse().find((m: any) => m.role === 'user')?.content ?? '';
      return json(200, { model: body.model, content: [{ type: 'text', text: state.answer(String(user), String(body.system ?? '')) }], stop_reason: 'end_turn', usage: { input_tokens: 150, output_tokens: 40 } });
    }
    return json(404, { error: { message: `mock-ai: no route ${path}` } });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const addr = server.address() as any;
  return { url: `http://127.0.0.1:${addr.port}`, calls, state, close: () => new Promise((r) => server.close(() => r())) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startMockAi(Number(process.argv[2] ?? 4300)).then((m) => console.log(`mock AI on ${m.url}`));
}
