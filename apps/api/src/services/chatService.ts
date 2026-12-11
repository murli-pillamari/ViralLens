import {
  ChatMessageDto,
  ChatRequest,
  ChatResponse,
  ChatSessionSummaryDto,
  CitationDto,
  GetChatHistoryQuery,
  GetChatHistoryResponse,
  GetSessionMessagesResponse,
} from '@virallens/shared';
import { pool, query } from '../db/pool';
import { AppError } from '../utils/errors';
import { answerQuestionWithRag } from './ragService';

interface ChatSessionRow {
  id: string;
  user_id: string;
  title: string;
  created_at: Date;
  updated_at: Date;
}

interface ChatMessageRow {
  id: string;
  session_id: string;
  role: 'user' | 'assistant';
  content: string;
  grounded: boolean | null;
  refusal_reason: string | null;
  citations: unknown;
  created_at: Date;
}

function mapSessionRow(row: ChatSessionRow): ChatSessionSummaryDto {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function parseCitations(raw: unknown): CitationDto[] {
  if (!Array.isArray(raw)) return [];
  const result: CitationDto[] = [];
  for (const item of raw) {
    if (typeof item === 'object' && item !== null) {
      const c = item as Partial<CitationDto>;
      if (typeof c.documentId === 'string' && typeof c.chunkId === 'string') {
        const quote = typeof c.quote === 'string' ? c.quote : (c.verbatimSnippet ?? '');
        const versionId = typeof c.versionId === 'string' ? c.versionId : (c.documentVersionId ?? '');
        result.push({
          sourceTag: typeof c.sourceTag === 'string' ? c.sourceTag : '[SRC]',
          documentId: c.documentId,
          versionId,
          documentVersionId: versionId,
          filename: typeof c.filename === 'string' ? c.filename : (c.documentTitle ?? 'Document'),
          documentTitle: typeof c.documentTitle === 'string' ? c.documentTitle : (c.filename ?? 'Document'),
          versionNumber: typeof c.versionNumber === 'number' ? c.versionNumber : 1,
          chunkId: c.chunkId,
          pageStart: typeof c.pageStart === 'number' ? c.pageStart : 1,
          pageEnd: typeof c.pageEnd === 'number' ? c.pageEnd : 1,
          sectionPath: typeof c.sectionPath === 'string' ? c.sectionPath : null,
          quote,
          verbatimSnippet: typeof c.verbatimSnippet === 'string' ? c.verbatimSnippet : quote,
          similarityScore: typeof c.similarityScore === 'number' ? c.similarityScore : 0,
          ...(c.documentDeleted !== undefined ? { documentDeleted: c.documentDeleted } : {}),
        });
      }
    }
  }
  return result;
}

function mapMessageRow(row: ChatMessageRow): ChatMessageDto {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    answered: row.grounded,
    grounded: row.grounded,
    refusalReason: row.refusal_reason,
    citations: parseCitations(row.citations),
    createdAt: row.created_at.toISOString(),
  };
}

function buildSessionTitleFromMessage(message: string): string {
  const cleaned = message.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= 60) return cleaned || 'New Conversation';
  return `${cleaned.slice(0, 57)}...`;
}

export async function listChatSessions(userId: string): Promise<ChatSessionSummaryDto[]> {
  const res = await query<ChatSessionRow>(
    `SELECT id, user_id, title, created_at, updated_at
     FROM chat_sessions
     WHERE user_id = $1
     ORDER BY updated_at DESC
     LIMIT 100`,
    [userId]
  );
  return res.rows.map(mapSessionRow);
}

export async function createChatSession(
  userId: string,
  title?: string
): Promise<ChatSessionSummaryDto> {
  const resolvedTitle = title?.trim() || 'New Conversation';
  const res = await query<ChatSessionRow>(
    `INSERT INTO chat_sessions (user_id, title)
     VALUES ($1, $2)
     RETURNING id, user_id, title, created_at, updated_at`,
    [userId, resolvedTitle]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create chat session');
  }
  return mapSessionRow(row);
}

export async function getSessionMessages(
  userId: string,
  sessionId: string,
  limit = 100
): Promise<GetSessionMessagesResponse> {
  const sessionRes = await query<ChatSessionRow>(
    `SELECT id, user_id, title, created_at, updated_at
     FROM chat_sessions
     WHERE id = $1 AND user_id = $2
     LIMIT 1`,
    [sessionId, userId]
  );
  const sessionRow = sessionRes.rows[0];
  if (!sessionRow) {
    throw new AppError(404, 'NOT_FOUND', 'Chat session not found');
  }

  const msgRes = await query<ChatMessageRow>(
    `SELECT id, session_id, role, content, grounded, refusal_reason, citations, created_at
     FROM chat_messages
     WHERE session_id = $1 AND user_id = $2
     ORDER BY created_at ASC
     LIMIT $3`,
    [sessionId, userId, limit]
  );

  return {
    session: mapSessionRow(sessionRow),
    messages: msgRes.rows.map(mapMessageRow),
  };
}

export async function getChatHistory(
  userId: string,
  params: GetChatHistoryQuery
): Promise<GetChatHistoryResponse> {
  const sessions = await listChatSessions(userId);

  let activeSession: ChatSessionSummaryDto | null = null;
  if (params.sessionId) {
    activeSession = sessions.find((s) => s.id === params.sessionId) ?? null;
    if (!activeSession) {
      // Check DB directly in case >100 sessions exist, otherwise 404
      const checkRes = await query<ChatSessionRow>(
        `SELECT id, user_id, title, created_at, updated_at
         FROM chat_sessions
         WHERE id = $1 AND user_id = $2
         LIMIT 1`,
        [params.sessionId, userId]
      );
      const found = checkRes.rows[0];
      if (!found) {
        throw new AppError(404, 'NOT_FOUND', 'Chat session not found');
      }
      activeSession = mapSessionRow(found);
    }
  } else {
    activeSession = sessions[0] ?? null;
  }

  if (!activeSession) {
    return {
      sessions,
      activeSession: null,
      messages: [],
    };
  }

  const msgRes = await query<ChatMessageRow>(
    `SELECT id, session_id, role, content, grounded, refusal_reason, citations, created_at
     FROM chat_messages
     WHERE session_id = $1 AND user_id = $2
     ORDER BY created_at ASC
     LIMIT $3`,
    [activeSession.id, userId, params.limit]
  );

  return {
    sessions,
    activeSession,
    messages: msgRes.rows.map(mapMessageRow),
  };
}

export async function sendChatMessage(
  userId: string,
  input: ChatRequest
): Promise<ChatResponse> {
  // 1. Validate existing session ownership upfront if sessionId is provided
  let existingSession: ChatSessionRow | null = null;
  if (input.sessionId) {
    const sessRes = await query<ChatSessionRow>(
      `SELECT id, user_id, title, created_at, updated_at
       FROM chat_sessions
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [input.sessionId, userId]
    );
    existingSession = sessRes.rows[0] ?? null;
    if (!existingSession) {
      throw new AppError(404, 'NOT_FOUND', 'Chat session not found');
    }
  }

  // 2. Run grounded RAG retrieval + verification (validates documentIds ownership too)
  const ragResult = await answerQuestionWithRag(userId, input.message, input.documentIds);

  // 3. Persist session + user message + assistant message in a single transaction
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let sessionRow: ChatSessionRow;
    if (existingSession) {
      const updRes = await client.query<ChatSessionRow>(
        `UPDATE chat_sessions
         SET updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, user_id, title, created_at, updated_at`,
        [existingSession.id, userId]
      );
      const updated = updRes.rows[0];
      if (!updated) {
        throw new AppError(404, 'NOT_FOUND', 'Chat session not found');
      }
      sessionRow = updated;
    } else {
      const newSessRes = await client.query<ChatSessionRow>(
        `INSERT INTO chat_sessions (user_id, title)
         VALUES ($1, $2)
         RETURNING id, user_id, title, created_at, updated_at`,
        [userId, buildSessionTitleFromMessage(input.message)]
      );
      const created = newSessRes.rows[0];
      if (!created) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create chat session');
      }
      sessionRow = created;
    }

    const scopedIdsJson = JSON.stringify(input.documentIds ?? []);

    const userMsgRes = await client.query<ChatMessageRow>(
      `INSERT INTO chat_messages (
         session_id, user_id, role, content, grounded, refusal_reason, citations, scoped_document_ids
       )
       VALUES ($1, $2, 'user', $3, NULL, NULL, '[]'::jsonb, $4::jsonb)
       RETURNING id, session_id, role, content, grounded, refusal_reason, citations, created_at`,
      [sessionRow.id, userId, input.message, scopedIdsJson]
    );

    const assistantMsgRes = await client.query<ChatMessageRow>(
      `INSERT INTO chat_messages (
         session_id, user_id, role, content, grounded, refusal_reason, citations, scoped_document_ids
       )
       VALUES ($1, $2, 'assistant', $3, $4, $5, $6::jsonb, $7::jsonb)
       RETURNING id, session_id, role, content, grounded, refusal_reason, citations, created_at`,
      [
        sessionRow.id,
        userId,
        ragResult.answerMarkdown,
        ragResult.answered,
        ragResult.refusalReason,
        JSON.stringify(ragResult.citations),
        scopedIdsJson,
      ]
    );

    const userMsgRow = userMsgRes.rows[0];
    const assistantMsgRow = assistantMsgRes.rows[0];
    if (!userMsgRow || !assistantMsgRow) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to persist chat messages');
    }

    await client.query('COMMIT');

    const session = mapSessionRow(sessionRow);
    return {
      sessionId: session.id,
      session,
      answered: ragResult.answered,
      answerMarkdown: ragResult.answerMarkdown,
      citations: ragResult.citations,
      userMessage: mapMessageRow(userMsgRow),
      assistantMessage: mapMessageRow(assistantMsgRow),
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
