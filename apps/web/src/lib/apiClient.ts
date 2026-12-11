import type { ApiErrorResponse } from '@virallens/shared';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export class ApiClientError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ApiClientError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    let errorCode = 'INTERNAL_ERROR';
    let message = `Request failed with status ${response.status}`;
    try {
      const payload = (await response.json()) as Partial<ApiErrorResponse>;
      if (payload.error?.code) {
        errorCode = payload.error.code;
      }
      if (payload.error?.message) {
        message = payload.error.message;
      }
    } catch {
      // Non-JSON error response
    }
    throw new ApiClientError(response.status, errorCode, message);
  }

  return (await response.json()) as T;
}
