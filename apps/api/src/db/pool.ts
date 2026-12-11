import { Pool, QueryResult, QueryResultRow } from 'pg';
import { env } from '../config/env';

export function shouldUsePgSsl(databaseUrl: string, nodeEnv: string): boolean {
  if (/sslmode=disable/i.test(databaseUrl)) {
    return false;
  }
  return nodeEnv === 'production' || /sslmode=require/i.test(databaseUrl);
}

const useSsl = shouldUsePgSsl(env.DATABASE_URL, env.NODE_ENV);

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  max: env.IS_VERCEL ? 5 : 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL idle client error:', err);
});

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: readonly unknown[]
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params ? [...params] : undefined);
}
