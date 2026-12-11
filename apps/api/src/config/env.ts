import path from 'node:path';
import fs from 'node:fs';
import dotenv from 'dotenv';
import { z } from 'zod';

const candidateEnvPaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '../../.env'),
];

for (const envPath of candidateEnvPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    break;
  }
}

const isVercel = Boolean(process.env['VERCEL']);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(8, 'JWT_SECRET must be at least 8 characters'),
  GEMINI_API_KEY: z.string().default(''),
  FRONTEND_URL: z.string().url('FRONTEND_URL must be a valid URL').default('http://localhost:3000'),
  STORAGE_DIR: z
    .string()
    .optional()
    .transform((v) => {
      const trimmed = v?.trim();
      if (trimmed) return trimmed;
      return isVercel ? '/tmp/uploads' : './uploads';
    }),
  MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(100).optional(),
  NEXT_PUBLIC_MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(100).optional(),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  IS_VERCEL: isVercel,
};

if (env.NODE_ENV === 'production' && env.JWT_SECRET === 'change-me-in-production') {
  console.error('FATAL: Default JWT_SECRET cannot be used in production.');
  process.exit(1);
}

export function requireGeminiApiKey(): string {
  if (!env.GEMINI_API_KEY.trim()) {
    throw new Error('GEMINI_API_KEY is required for LLM and embedding operations.');
  }
  return env.GEMINI_API_KEY;
}
