import fs from 'node:fs';
import { Application } from 'express';
import { createApp } from './app';
import { env } from './config/env';
import { pool } from './db/pool';
import { resolveStorageRoot } from './services/extractor';

function ensureStorageDir(): void {
  fs.mkdirSync(resolveStorageRoot(), { recursive: true });
}

function startServer(expressApp: Application): void {
  ensureStorageDir();
  if (!env.GEMINI_API_KEY.trim()) {
    console.warn(
      '[api] GEMINI_API_KEY is not set; LLM/embedding endpoints will reject requests until configured.'
    );
  }

  const server = expressApp.listen(env.PORT, () => {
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

const app = createApp();

if (!process.env['VERCEL']) {
  startServer(app);
}

export default app;
