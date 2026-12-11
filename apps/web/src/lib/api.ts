import type {
  ApiErrorResponse,
  AuthResponse,
  ChatRequest,
  ChatResponse,
  CreateChatSessionResponse,
  DeleteDocumentResponse,
  GetChatHistoryQuery,
  GetChatHistoryResponse,
  GetDocumentResponse,
  GetMeResponse,
  GetSessionMessagesResponse,
  ListChatSessionsResponse,
  ListDocumentsQuery,
  ListDocumentsResponse,
  LoginRequest,
  LogoutResponse,
  SignupRequest,
  UploadDocumentResponse,
} from '@virallens/shared';

export const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL?.replace(/\/+$/, '') || 'http://localhost:4000';

export class ApiClientError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, string[]> | undefined;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, string[]> | undefined
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers,
      credentials: 'include',
    });
  } catch {
    throw new ApiClientError(
      0,
      'NETWORK_ERROR',
      'Unable to reach the ViralLens API server. Check that the backend is running.'
    );
  }

  if (!response.ok) {
    let code = 'INTERNAL_ERROR';
    let message = `Request failed (${response.status})`;
    let details: Record<string, string[]> | undefined;

    try {
      const payload = (await response.json()) as Partial<ApiErrorResponse>;
      if (payload.error?.code) code = payload.error.code;
      if (payload.error?.message) message = payload.error.message;
      if (payload.error?.details) details = payload.error.details;
    } catch {
      // Non-JSON error body
    }

    throw new ApiClientError(response.status, code, message, details);
  }

  return (await response.json()) as T;
}

export const api = {
  auth: {
    signup(payload: SignupRequest): Promise<AuthResponse> {
      return requestJson<AuthResponse>('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    login(payload: LoginRequest): Promise<AuthResponse> {
      return requestJson<AuthResponse>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    logout(): Promise<LogoutResponse> {
      return requestJson<LogoutResponse>('/api/auth/logout', {
        method: 'POST',
      });
    },
    me(): Promise<GetMeResponse> {
      return requestJson<GetMeResponse>('/api/auth/me', {
        method: 'GET',
      });
    },
  },

  documents: {
    list(query: Partial<ListDocumentsQuery> = {}): Promise<ListDocumentsResponse> {
      const params = new URLSearchParams();
      if (query.search) params.set('search', query.search);
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      if (query.offset !== undefined) params.set('offset', String(query.offset));
      const qs = params.toString();
      return requestJson<ListDocumentsResponse>(`/api/documents${qs ? `?${qs}` : ''}`, {
        method: 'GET',
      });
    },
    get(documentId: string): Promise<GetDocumentResponse> {
      return requestJson<GetDocumentResponse>(`/api/documents/${encodeURIComponent(documentId)}`, {
        method: 'GET',
      });
    },
    upload(params: {
      file: File;
      title?: string | undefined;
      replaceDocumentId?: string | undefined;
    }): Promise<UploadDocumentResponse> {
      const formData = new FormData();
      formData.append('file', params.file);
      if (params.title && params.title.trim()) {
        formData.append('title', params.title.trim());
      }
      if (params.replaceDocumentId) {
        formData.append('replaceDocumentId', params.replaceDocumentId);
      }
      return requestJson<UploadDocumentResponse>('/api/documents/upload', {
        method: 'POST',
        body: formData,
      });
    },
    delete(documentId: string): Promise<DeleteDocumentResponse> {
      return requestJson<DeleteDocumentResponse>(
        `/api/documents/${encodeURIComponent(documentId)}`,
        {
          method: 'DELETE',
        }
      );
    },
  },

  chat: {
    send(payload: ChatRequest): Promise<ChatResponse> {
      return requestJson<ChatResponse>('/api/chat', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    listSessions(): Promise<ListChatSessionsResponse> {
      return requestJson<ListChatSessionsResponse>('/api/chat/sessions', {
        method: 'GET',
      });
    },
    createSession(title?: string): Promise<CreateChatSessionResponse> {
      return requestJson<CreateChatSessionResponse>('/api/chat/sessions', {
        method: 'POST',
        body: JSON.stringify(title ? { title } : {}),
      });
    },
    getSessionMessages(
      sessionId: string,
      limit = 100
    ): Promise<GetSessionMessagesResponse> {
      return requestJson<GetSessionMessagesResponse>(
        `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`,
        { method: 'GET' }
      );
    },
    history(params: Partial<GetChatHistoryQuery> = {}): Promise<GetChatHistoryResponse> {
      const qs = new URLSearchParams();
      if (params.sessionId) qs.set('sessionId', params.sessionId);
      if (params.limit !== undefined) qs.set('limit', String(params.limit));
      const str = qs.toString();
      return requestJson<GetChatHistoryResponse>(`/api/chat/history${str ? `?${str}` : ''}`, {
        method: 'GET',
      });
    },
  },
};
