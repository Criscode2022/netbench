import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
}

export interface Queryable {
  query: (sql: string, params?: unknown[]) => Promise<QueryResult>;
}

const url = process.env.DATABASE_URL?.trim();
let pool: Queryable | null = url
  ? new pg.Pool({ connectionString: url, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 15_000 })
  : null;
let initPromise: Promise<void> | null = null;

export function getPool(): Queryable | null {
  return pool;
}

/** Test helper: swap the backing store (Neon pool or an in-memory fake). */
export function setPool(next: Queryable | null): void {
  pool = next;
  initPromise = null;
}

/** Idempotent schema init; memoised per pool and retried automatically if a cold wake fails. */
export function initDb(): Promise<void> {
  const p = getPool();
  if (!p) return Promise.resolve();
  if (!initPromise) {
    const schemaPath = join(dirname(fileURLToPath(import.meta.url)), '../../../sql/schema.sql');
    const sql = readFileSync(schemaPath, 'utf8');
    initPromise = p
      .query(sql)
      .then(() => {
        console.log('Neon/Postgres schema ensured');
      })
      .catch((err) => {
        initPromise = null;
        throw err;
      });
  }
  return initPromise;
}

/** Ensures the Postgres schema is ready before a DB query runs (no-op for in-memory mode). */
export async function ensureDb(): Promise<void> {
  await initDb();
}
