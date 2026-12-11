import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app';
import { env } from './config/env';
import { pool } from './db/pool';

function ensureStorageDir(): void {
  const resolved = path.resolve(process.cwd(), env.STORAGE_DIR);
  fs.mkdirSync(resolved, { recursive: true });
}

function start(): void {
  ensureStorageDir();
  if (!env.GEMINI_API_KEY.trim()) {
    console.warn('[api] GEMINI_API_KEY is not set; LLM/embedding endpoints will reject requests until configured.');
  }

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    console.log(`[api] ViralLens API listening on http://localhost:${env.PORT}`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[api] Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

start();
