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
    details?: Record<string, string[]> | undefined;
    requestId: string;
  };
}

export type DocumentProcessingStatus = 'processing' | 'ready' | 'failed';

export interface UserDto {
  id: string;
  email: string;
  fullName: string;
  createdAt: string;
}

export interface AuthResponse {
  accessToken: string;
  expiresInSeconds: number;
  user: UserDto;
}

export interface LogoutResponse {
  success: true;
}

export interface GetMeResponse {
  user: UserDto;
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
  docType?: string | undefined;
  summaryBullets?: string[] | undefined;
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

export interface UploadDocumentResponse {
  document: DocumentDetailDto;
  supersededVersionNumber: number | null;
  chunksCreated: number;
}

export interface ListDocumentsResponse {
  documents: DocumentDetailDto[];
  total: number;
  limit: number;
  offset: number;
}

export interface GetDocumentResponse {
  document: DocumentDetailDto;
}

export interface DeleteDocumentResponse {
  deletedDocumentId: string;
  versionsDeleted: number;
  chunksDeleted: number;
  filesRemoved: number;
}

export interface CitationDto {
  sourceTag: string;
  documentId: string;
  versionId: string;
  documentVersionId: string;
  filename: string;
  documentTitle: string;
  versionNumber: number;
  chunkId: string;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  quote: string;
  verbatimSnippet: string;
  similarityScore: number;
  documentDeleted?: boolean | undefined;
}

export interface ChatMessageDto {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  answered: boolean | null;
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

export interface ChatResponse {
  sessionId: string;
  session: ChatSessionSummaryDto;
  answered: boolean;
  answerMarkdown: string;
  citations: CitationDto[];
  userMessage: ChatMessageDto;
  assistantMessage: ChatMessageDto;
}

export interface ListChatSessionsResponse {
  sessions: ChatSessionSummaryDto[];
}

export interface CreateChatSessionResponse {
  session: ChatSessionSummaryDto;
}

export interface GetSessionMessagesResponse {
  session: ChatSessionSummaryDto;
  messages: ChatMessageDto[];
}

export interface GetChatHistoryResponse {
  sessions: ChatSessionSummaryDto[];
  activeSession: ChatSessionSummaryDto | null;
  messages: ChatMessageDto[];
}
