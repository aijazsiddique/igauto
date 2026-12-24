import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from './db.js';

const here = path.dirname(fileURLToPath(import.meta.url));

async function findMigrationsDir(): Promise<string> {
  const candidates = [
    process.env.MIGRATIONS_DIR,
    path.resolve(here, '../migrations'),
    path.resolve(here, '../../server/migrations'),
    path.resolve(process.cwd(), 'server/migrations'),
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {}
  }
  throw new Error('migrations directory not found');
}

export async function migrate(log: (m: string) => void = () => {}) {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
  const dir = await findMigrationsDir();
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied = new Set((await sql<{ name: string }[]>`SELECT name FROM schema_migrations`).map((r) => r.name));
  for (const f of files) {
    if (applied.has(f)) continue;
    const body = await fs.readFile(path.join(dir, f), 'utf8');
    await sql.begin(async (tx) => {
      // advisory lock so two containers starting at once do not race
      await tx`SELECT pg_advisory_xact_lock(424242)`;
      const again = await tx`SELECT 1 FROM schema_migrations WHERE name = ${f}`;
      if (again.length) return;
      await tx.unsafe(body);
      await tx`INSERT INTO schema_migrations (name) VALUES (${f})`;
    });
    log(`applied migration ${f}`);
  }
}
