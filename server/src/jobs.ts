import { sql } from './db.js';
import { logger } from './logger.js';

export type JobHandler = (payload: any, job: { id: string; attempts: number }) => Promise<void>;

const handlers = new Map<string, JobHandler>();

export function registerJob(type: string, handler: JobHandler) {
  handlers.set(type, handler);
}

export interface EnqueueOpts {
  runAt?: Date;
  delayMs?: number;
  maxAttempts?: number;
  dedupeKey?: string;
}

export async function enqueue(type: string, payload: unknown, opts: EnqueueOpts = {}): Promise<void> {
  const runAt = opts.runAt ?? new Date(Date.now() + (opts.delayMs ?? 0));
  await sql`
    INSERT INTO jobs (type, payload, run_at, max_attempts, dedupe_key)
    VALUES (${type}, ${sql.json(payload as any)}, ${runAt}, ${opts.maxAttempts ?? 5}, ${opts.dedupeKey ?? null})
    ON CONFLICT DO NOTHING`;
  kick();
}

/** Claim one due job atomically */
async function claim() {
  const rows = await sql<{ id: string; type: string; payload: any; attempts: number; max_attempts: number }[]>`
    UPDATE jobs SET status = 'running', locked_at = now(), attempts = attempts + 1
    WHERE id = (
      SELECT id FROM jobs WHERE status = 'pending' AND run_at <= now()
      ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    RETURNING id, type, payload, attempts, max_attempts`;
  return rows[0];
}

function backoffMs(attempt: number) {
  return Math.min(60 * 60_000, 15_000 * 2 ** (attempt - 1));
}

export class RetryLater extends Error {
  constructor(message: string, public delayMs: number) {
    super(message);
  }
}

/** Put a job back in the queue. If an equal job (same dedupe key) was queued meanwhile, this one is dropped instead. */
async function backToPending(id: string, msg: string, delayMs: number, keepAttempts: boolean) {
  try {
    await sql`UPDATE jobs SET status = 'pending', attempts = attempts - ${keepAttempts ? 1 : 0},
      run_at = now() + ${delayMs + ' milliseconds'}::interval, last_error = ${msg} WHERE id = ${id}`;
  } catch (err: any) {
    if (err?.code !== '23505') throw err;
    await sql`UPDATE jobs SET status = 'done', finished_at = now(), last_error = ${msg + ' (superseded by a newer queued job)'} WHERE id = ${id}`;
  }
}

async function runOne(): Promise<boolean> {
  const job = await claim();
  if (!job) return false;
  const handler = handlers.get(job.type);
  try {
    if (!handler) throw new Error(`no handler for job type ${job.type}`);
    await handler(job.payload, { id: job.id, attempts: job.attempts });
    await sql`UPDATE jobs SET status = 'done', finished_at = now(), last_error = NULL WHERE id = ${job.id}`;
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 2000);
    if (err instanceof RetryLater) {
      // does not count as a failed attempt
      await backToPending(job.id, msg, err.delayMs, true);
    } else if (job.attempts >= job.max_attempts) {
      logger.error({ jobId: job.id, type: job.type, err: msg }, 'job failed permanently');
      await sql`UPDATE jobs SET status = 'failed', finished_at = now(), last_error = ${msg} WHERE id = ${job.id}`;
    } else {
      logger.warn({ jobId: job.id, type: job.type, err: msg, attempt: job.attempts }, 'job failed, will retry');
      await backToPending(job.id, msg, backoffMs(job.attempts), false);
    }
  }
  return true;
}

let running = false;
let stopped = true;
let timer: NodeJS.Timeout | null = null;
let wake: (() => void) | null = null;
const CONCURRENCY = Number(process.env.JOB_CONCURRENCY ?? 4);
let active = 0;

function kick() {
  if (wake) wake();
}

async function loop() {
  while (!stopped) {
    let did = false;
    try {
      while (!stopped && active < CONCURRENCY) {
        active++;
        const ran = await runOne().finally(() => {
          active--;
        });
        if (!ran) break;
        did = true;
      }
    } catch (err) {
      logger.error({ err }, 'job loop error');
    }
    if (!did) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, 1000);
      });
      wake = null;
    }
  }
  running = false;
}

/** Recover jobs stuck in running (crashed worker) */
async function recoverStale() {
  await sql`UPDATE jobs j SET status = 'pending', locked_at = NULL WHERE j.status = 'running' AND j.locked_at < now() - interval '10 minutes'
    AND (j.dedupe_key IS NULL OR NOT EXISTS (SELECT 1 FROM jobs p WHERE p.status = 'pending' AND p.dedupe_key = j.dedupe_key))`;
  await sql`UPDATE jobs SET status = 'failed', finished_at = now(), last_error = 'worker stopped while running' WHERE status = 'running' AND locked_at < now() - interval '10 minutes'`;
}

/** True when this process runs the background worker (so waiting for a job makes sense). */
export function workerRunning() {
  return running && !stopped;
}

export function startWorker() {
  if (running) return;
  running = true;
  stopped = false;
  recoverStale().catch(() => {});
  // run several parallel loops for concurrency
  for (let i = 0; i < CONCURRENCY; i++) loop();
}

export async function stopWorker() {
  stopped = true;
  if (timer) clearTimeout(timer);
  kick();
  // wait for in-flight jobs (max 10s)
  const until = Date.now() + 10_000;
  while (active > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
}

/** Process all due jobs now (used by tests) */
export async function drainJobs(maxRounds = 200) {
  for (let i = 0; i < maxRounds; i++) {
    const ran = await runOne();
    if (!ran) return;
  }
}
