import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { env } from '../config/env';
import { shouldUsePgSsl } from './pool';

function createMigrationPool(): Pool {
  const useSsl = shouldUsePgSsl(env.DATABASE_URL, env.NODE_ENV);
  return new Pool({
    connectionString: env.DATABASE_URL,
    ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
    max: 2,
    connectionTimeoutMillis: 10_000,
  });
}

export async function runMigrations(): Promise<void> {
  const migrationsDir = path.resolve(__dirname, 'migrations');
  const files = (await fs.readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const migrationPool = createMigrationPool();
  const client = await migrationPool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedRes = await client.query<{ name: string }>(
      'SELECT name FROM schema_migrations'
    );
    const applied = new Set(appliedRes.rows.map((r) => r.name));

    for (const file of files) {
      if (applied.has(file)) {
        continue;
      }

      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING',
          [file]
        );
        await client.query('COMMIT');
        console.log(`[db:migrate] Applied migration: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
    await migrationPool.end();
  }
}

if (require.main === module) {
  runMigrations()
    .then(() => {
      console.log('[db:migrate] All migrations up to date.');
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error('[db:migrate] Migration failed:', err);
      process.exit(1);
    });
}
