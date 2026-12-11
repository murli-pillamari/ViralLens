# API Contract — Express REST API

This document specifies every REST endpoint exposed by `/apps/api`, including authentication rules, shared TypeScript request/response interfaces (placed in `/packages/shared`), and exact HTTP status/error codes.

Base URL (local dev): `http://localhost:4000` (all endpoints prefixed with `/api`).

---

## 1. Conventions & Shared Envelope

### 1.1 Authentication
- **Mechanism**: Signed HS256 JWT stored in an `HttpOnly` cookie (`vl_access_token`), with `sameSite: 'lax', secure: false` on `localhost` (non-production) and `sameSite: 'none', secure: true` when `NODE_ENV === 'production'` (with CORS `origin: FRONTEND_URL, credentials: true`). `Authorization: Bearer <token>` is also accepted as a fallback for non-browser API tests if present.
- **Extraction Precedence**: Middleware checks `req.cookies.vl_access_token` (or `Authorization: Bearer <token>`), verifies signature and expiration, and attaches `req.userId` exclusively from the verified JWT payload (`sub`). Client-supplied `userId` values in bodies, query strings, or headers are ignored or rejected.

### 1.2 Standard Error Envelope
Every non-2xx response returns a uniform JSON body:

```ts
export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'EMAIL_ALREADY_EXISTS'
  | 'INVALID_CREDENTIALS'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'EXTRACTION_FAILED'
  | 'RATE_LIMITED'
  | 'UPSTREAM_LLM_ERROR'
  | 'INTERNAL_ERROR';

export interface ApiErrorResponse {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, string[]>;
    requestId: string;
  };
}
```

---

## 2. Shared TypeScript Domain Types

```ts
export type SupportedMimeType =
  | 'application/pdf'
  | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'text/plain'
  | 'text/markdown';

export type DocumentProcessingStatus = 'processing' | 'ready' | 'failed';

export interface UserDto {
  id: string;
  email: string;
  fullName: string;
  createdAt: string; // ISO 8601
}

export interface DocumentVersionSummaryDto {
  id: string;
  versionNumber: number;
  isActive: boolean;
  processingStatus: DocumentProcessingStatus;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  pageCount: number;
  summary: string | null;
  keyTopics: string[];
  suggestedQuestions: string[];
  supersededAt: string | null;
  createdAt: string;
}

export interface DocumentListItemDto {
  id: string;
  title: string;
  canonicalName: string;
  activeVersion: DocumentVersionSummaryDto;
  versionCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentDetailDto extends DocumentListItemDto {
  versions: DocumentVersionSummaryDto[];
}

export interface CitationDto {
  documentId: string;
  documentVersionId: string;
  documentTitle: string;
  versionNumber: number;
  chunkId: string;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  verbatimSnippet: string;
  similarityScore: number;
  documentDeleted?: boolean;
}

export interface ChatMessageDto {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  grounded: boolean | null;
  refusalReason: string | null;
  citations: CitationDto[];
  createdAt: string;
}

export interface ChatSessionSummaryDto {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}
```

---

## 3. Auth Endpoints

### 3.1 `POST /api/auth/signup`
Creates a new user account, hashes the password (`argon2id` or `bcrypt` cost >= 12), and returns an access token.

- **Auth**: Public
- **Request Body (`SignupRequest`)**:
  ```ts
  export interface SignupRequest {
    email: string;     // Trimmed, lowercased, valid email format
    password: string;  // Min 8 chars, max 128 chars
    fullName: string;  // Min 1 char, max 120 chars
  }
  ```
- **Response (`201 Created` — `AuthResponse`)**:
  ```ts
  export interface AuthResponse {
    accessToken: string;
    expiresInSeconds: number;
    user: UserDto;
  }
  ```
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — Invalid email, weak/short password, missing `fullName`.
  - `409 Conflict` (`EMAIL_ALREADY_EXISTS`) — Account with normalized email already exists.
  - `500 Internal Server Error` (`INTERNAL_ERROR`)

---

### 3.2 `POST /api/auth/login`
Authenticates an existing user with email + password and issues a JWT.

- **Auth**: Public
- **Request Body (`LoginRequest`)**:
  ```ts
  export interface LoginRequest {
    email: string;
    password: string;
  }
  ```
- **Response (`200 OK` — `AuthResponse`)**: Same shape as `SignupRequest` response (`AuthResponse`).
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — Missing or malformed fields.
  - `401 Unauthorized` (`INVALID_CREDENTIALS`) — Email not found or password mismatch (identical message to prevent user enumeration).
  - `429 Too Many Requests` (`RATE_LIMITED`) — Excessive failed login attempts.

---

### 3.3 `POST /api/auth/logout`
Clears the HTTP-only `vl_access_token` cookie using matching cookie attributes.

- **Auth**: Public (idempotent)
- **Response (`200 OK` — `LogoutResponse`)**:
  ```ts
  export interface LogoutResponse {
    success: true;
  }
  ```

---

### 3.4 `GET /api/auth/me`
Returns the currently authenticated user profile derived from the JWT.

- **Auth**: Required (`Bearer` token or `vl_access_token` cookie)
- **Request**: No body or query params.
- **Response (`200 OK` — `GetMeResponse`)**:
  ```ts
  export interface GetMeResponse {
    user: UserDto;
  }
  ```
- **Errors**:
  - `401 Unauthorized` (`UNAUTHORIZED`) — Missing, expired, or invalid JWT, or user no longer exists.

---

## 4. Document Endpoints

### 4.1 `POST /api/documents/upload`
Uploads a document (`PDF`, `DOCX`, `TXT`, or `MD`), runs layout/table-preserving extraction, chunks and embeds it, generates auto-discovery metadata (summary, key topics, 3 suggested questions), and atomically creates or supersedes the active document version.

- **Auth**: Required
- **Content-Type**: `multipart/form-data`
- **Form Fields**:
  ```ts
  // Multer file field: "file" (max 25 MB)
  export interface UploadDocumentFields {
    title?: string;       // Optional display title; defaults to filename without extension
    documentId?: string;  // Optional UUID of existing owned document to supersede explicitly
  }
  ```
  - **Versioning Rule**: If `documentId` is provided, it must belong to `req.auth.userId` (otherwise `404`). If `documentId` is omitted, the backend checks `(user_id, canonical_name)` (lowercased, trimmed filename); if a document with that `canonical_name` already exists for the user, it is automatically superseded as `versionNumber + 1`.
- **Response (`201 Created` — `UploadDocumentResponse`)**:
  ```ts
  export interface UploadDocumentResponse {
    document: DocumentDetailDto;
    supersededVersionNumber: number | null; // e.g., 1 if this upload created v2
    chunksCreated: number;
  }
  ```
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — Missing `file` field or invalid `documentId` UUID.
  - `401 Unauthorized` (`UNAUTHORIZED`)
  - `404 Not Found` (`NOT_FOUND`) — Supplied `documentId` does not exist or belongs to another user.
  - `409 Conflict` (`CONFLICT`) — Concurrent upload already in progress for the same document.
  - `413 Payload Too Large` (`PAYLOAD_TOO_LARGE`) — File exceeds `25 MB`.
  - `415 Unsupported Media Type` (`UNSUPPORTED_MEDIA_TYPE`) — Extension or magic-byte MIME check is not PDF, DOCX, TXT, or MD.
  - `422 Unprocessable Entity` (`EXTRACTION_FAILED`) — File is empty, corrupt, password-protected PDF, or contains zero extractable text (e.g., scanned image-only PDF without OCR).
  - `502 Bad Gateway` (`UPSTREAM_LLM_ERROR`) — Embedding or auto-discovery LLM call failed (prior active version remains untouched).

---

### 4.2 `GET /api/documents`
Lists all active documents belonging to the authenticated user (`WHERE user_id = $userId AND v.is_active = TRUE`).

- **Auth**: Required
- **Query Params (`ListDocumentsQuery`)**:
  ```ts
  export interface ListDocumentsQuery {
    search?: string;  // Optional case-insensitive filter on title or originalFilename
    limit?: number;   // Default 50, min 1, max 100
    offset?: number;  // Default 0, min 0
  }
  ```
- **Response (`200 OK` — `ListDocumentsResponse`)**:
  ```ts
  export interface ListDocumentsResponse {
    documents: DocumentListItemDto[];
    total: number;
    limit: number;
    offset: number;
  }
  ```
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — Invalid pagination parameters.
  - `401 Unauthorized` (`UNAUTHORIZED`)

---

### 4.3 `GET /api/documents/:id`
Fetches full details for a single document owned by the authenticated user, including its active version's auto-discovery metadata and complete version history (`versions[]`).

- **Auth**: Required
- **Path Params**: `id: string` (UUID)
- **Response (`200 OK` — `GetDocumentResponse`)**:
  ```ts
  export interface GetDocumentResponse {
    document: DocumentDetailDto;
  }
  ```
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — `:id` is not a valid UUID.
  - `401 Unauthorized` (`UNAUTHORIZED`)
  - `404 Not Found` (`NOT_FOUND`) — Document does not exist or belongs to a different user.

---

### 4.4 `DELETE /api/documents/:id`
Permanently hard-deletes a document, all of its versions, all stored files on disk, and all vector embeddings (`document_chunks`) immediately.

- **Auth**: Required
- **Path Params**: `id: string` (UUID)
- **Response (`200 OK` — `DeleteDocumentResponse`)**:
  ```ts
  export interface DeleteDocumentResponse {
    deletedDocumentId: string;
    versionsDeleted: number;
    chunksDeleted: number;
    filesRemoved: number;
  }
  ```
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — `:id` is not a valid UUID.
  - `401 Unauthorized` (`UNAUTHORIZED`)
  - `404 Not Found` (`NOT_FOUND`) — Document does not exist or belongs to a different user.
  - `500 Internal Server Error` (`INTERNAL_ERROR`)

---

## 5. Chat & Grounded Q&A Endpoints

### 5.1 `POST /api/chat`
Submits a user question, retrieves relevant chunks strictly from the user's **active** documents (`user_id = $userId AND is_active = TRUE`), runs relevance thresholding and grounded generation, verifies citations verbatim, persists both user and assistant messages, and returns the grounded answer or explicit refusal.

- **Auth**: Required
- **Request Body (`ChatRequest`)**:
  ```ts
  export interface ChatRequest {
    message: string;        // Non-empty, trimmed, max 4000 chars
    sessionId?: string;     // Optional UUID; if omitted, creates a new chat_session
    documentIds?: string[]; // Optional UUID[] filter; all must be owned by userId
  }
  ```
- **Response (`200 OK` — `ChatResponse`)**:
  ```ts
  export interface ChatResponse {
    sessionId: string;
    userMessage: ChatMessageDto;
    assistantMessage: ChatMessageDto;
  }
  ```
  - When evidence is insufficient, `assistantMessage.grounded === false`, `assistantMessage.citations` is `[]`, `assistantMessage.refusalReason` explains why (e.g., `"NO_RELEVANT_ACTIVE_CHUNKS"` or `"INSUFFICIENT_EVIDENCE"`), and `assistantMessage.content` explicitly states that the uploaded active documents do not contain enough information to answer without guessing.
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — Empty message, message > 4000 chars, or invalid UUIDs.
  - `401 Unauthorized` (`UNAUTHORIZED`)
  - `404 Not Found` (`NOT_FOUND`) — Provided `sessionId` or any ID in `documentIds` does not exist or belongs to another user.
  - `429 Too Many Requests` (`RATE_LIMITED`)
  - `502 Bad Gateway` (`UPSTREAM_LLM_ERROR`) — Embedding or chat completion provider failure.

---

### 5.2 `GET /api/chat/history`
Retrieves the authenticated user's chat sessions and messages for a selected session (defaulting to the most recently updated session if `sessionId` is omitted).

- **Auth**: Required
- **Query Params (`GetChatHistoryQuery`)**:
  ```ts
  export interface GetChatHistoryQuery {
    sessionId?: string; // Optional UUID of specific session to load messages for
    limit?: number;     // Max messages returned for active session (default 50, max 200)
  }
  ```
- **Response (`200 OK` — `GetChatHistoryResponse`)**:
  ```ts
  export interface GetChatHistoryResponse {
    sessions: ChatSessionSummaryDto[];
    activeSession: ChatSessionSummaryDto | null;
    messages: ChatMessageDto[];
  }
  ```
- **Errors**:
  - `400 Bad Request` (`VALIDATION_ERROR`) — Invalid `sessionId` UUID or invalid `limit`.
  - `401 Unauthorized` (`UNAUTHORIZED`)
  - `404 Not Found` (`NOT_FOUND`) — Explicit `sessionId` does not exist or belongs to another user.
