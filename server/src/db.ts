import postgres from 'postgres';
import { config } from './config.js';

export const sql = postgres(config.databaseUrl, {
  max: Number(process.env.DB_POOL ?? 10),
  idle_timeout: 30,
  onnotice: () => {},
  transform: { undefined: null },
});

export type Sql = typeof sql;

export async function closeDb() {
  await sql.end({ timeout: 5 });
}
