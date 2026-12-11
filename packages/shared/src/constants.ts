export const EMBEDDING_DIMENSIONS = 768 as const;
export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001' as const;
export const GEMINI_CHAT_MODEL = 'gemini-3.8-flash' as const;
export const GEMINI_CHAT_FALLBACK_MODEL = 'gemini-3.5-flash' as const;

export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
export const CLOUD_MAX_FILE_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB (Vercel 4.5 MB body limit guard)

export const SUPPORTED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
] as const;

export type SupportedMimeType = (typeof SUPPORTED_MIME_TYPES)[number];

export const SUPPORTED_EXTENSIONS = ['.pdf', '.docx', '.txt', '.md'] as const;

export const AUTH_COOKIE_NAME = 'vl_access_token' as const;
export const JWT_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const BCRYPT_ROUNDS = 12 as const;
