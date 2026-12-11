import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DeleteDocumentResponse,
  DocumentDetailDto,
  DocumentProcessingStatus,
  DocumentVersionSummaryDto,
  EMBEDDING_DIMENSIONS,
  ListDocumentsQuery,
  ListDocumentsResponse,
  UploadDocumentResponse,
} from '@virallens/shared';
import { pool, query } from '../db/pool';
import { AppError } from '../utils/errors';
import { ChunkDraft, chunkExtractedMarkdown } from './chunker';
import {
  assertSafeStoragePath,
  extractDocumentMarkdown,
  removeFileSafely,
  stageUploadedFile,
} from './extractor';
import { DocumentDiscoveryResult, embedDocumentChunks, generateDocumentDiscovery } from './gemini';

interface DocumentRow {
  id: string;
  user_id: string;
  title: string;
  canonical_name: string;
  active_version_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface DocumentVersionRow {
  id: string;
  document_id: string;
  version_number: number;
  is_active: boolean;
  processing_status: DocumentProcessingStatus;
  original_filename: string;
  mime_type: string;
  file_size_bytes: string | number;
  page_count: number;
  summary: string | null;
  key_topics: unknown;
  suggested_questions: unknown;
  superseded_at: Date | null;
  created_at: Date;
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function formatSummaryText(discovery: DocumentDiscoveryResult): string {
  return `[${discovery.docType}]\n${discovery.summaryBullets.map((b) => `• ${b}`).join('\n')}`;
}

function parseSummaryFields(summary: string | null): {
  docType?: string | undefined;
  summaryBullets?: string[] | undefined;
} {
  if (!summary) return {};
  const lines = summary.split('\n').map((l) => l.trim()).filter(Boolean);
  const first = lines[0];
  let docType: string | undefined;
  let bulletLines = lines;

  if (first && /^\[(.+)\]$/.test(first)) {
    docType = first.slice(1, -1).trim();
    bulletLines = lines.slice(1);
  }

  const summaryBullets = bulletLines
    .map((l) => l.replace(/^[•*-]\s*/, '').trim())
    .filter(Boolean);

  return {
    ...(docType ? { docType } : {}),
    ...(summaryBullets.length > 0 ? { summaryBullets } : {}),
  };
}

function mapVersionRow(row: DocumentVersionRow): DocumentVersionSummaryDto {
  const parsed = parseSummaryFields(row.summary);
  return {
    id: row.id,
    versionNumber: row.version_number,
    isActive: row.is_active,
    processingStatus: row.processing_status,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    fileSizeBytes: Number(row.file_size_bytes),
    pageCount: row.page_count,
    ...(parsed.docType ? { docType: parsed.docType } : {}),
    ...(parsed.summaryBullets ? { summaryBullets: parsed.summaryBullets } : {}),
    summary: row.summary,
    keyTopics: parseStringArray(row.key_topics),
    suggestedQuestions: parseStringArray(row.suggested_questions),
    supersededAt: row.superseded_at ? row.superseded_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

function defaultTitleFromFilename(filename: string): string {
  const base = path.basename(filename).trim();
  const ext = path.extname(base);
  const withoutExt = ext ? base.slice(0, -ext.length) : base;
  return withoutExt.trim() || base;
}

function formatPgVector(vec: number[]): string {
  if (vec.length !== EMBEDDING_DIMENSIONS) {
    throw new AppError(
      500,
      'INTERNAL_ERROR',
      `Invalid vector dimension ${vec.length}, expected ${EMBEDDING_DIMENSIONS}`
    );
  }
  const safeNums = vec.map((v) => {
    if (!Number.isFinite(v)) {
      throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Embedding vector contains non-finite numbers');
    }
    return v;
  });
  return `[${safeNums.join(',')}]`;
}

export interface UploadDocumentParams {
  userId: string;
  originalFilename: string;
  buffer: Buffer;
  title?: string | undefined;
  replaceDocumentId?: string | undefined;
}

export async function uploadAndIngestDocument(
  params: UploadDocumentParams
): Promise<UploadDocumentResponse> {
  const { userId, originalFilename, buffer, title, replaceDocumentId } = params;

  // 1. Validate & stage binary to STORAGE_DIR/<userId>/<uuid>-<sanitizedFilename>
  const staged = await stageUploadedFile(userId, originalFilename, buffer);

  try {
    // 2. If replaceDocumentId is given, verify ownership upfront before calling Gemini
    if (replaceDocumentId) {
      const existingCheck = await query<{ id: string }>(
        `SELECT id FROM documents WHERE id = $1 AND user_id = $2 LIMIT 1`,
        [replaceDocumentId, userId]
      );
      if (!existingCheck.rows[0]) {
        throw new AppError(404, 'NOT_FOUND', 'Target document not found');
      }
    }

    // 3. Extract Markdown (with layout/table preservation & Gemini PDF fallback when needed)
    const extraction = await extractDocumentMarkdown(buffer, staged.extension);

    // 4. Table-aware chunking
    const chunks: ChunkDraft[] = chunkExtractedMarkdown(extraction.markdownText);
    if (chunks.length === 0) {
      throw new AppError(422, 'EXTRACTION_FAILED', 'Document produced zero indexable chunks');
    }

    // 5. Batched Gemini embeddings (gemini-embedding-001, 768 dims) & Auto-Discovery
    const [embeddings, discovery] = await Promise.all([
      embedDocumentChunks(chunks.map((c) => c.content)),
      generateDocumentDiscovery(extraction.markdownText, staged.originalFilename),
    ]);

    if (embeddings.length !== chunks.length) {
      throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Embedding count mismatch');
    }

    const summaryText = formatSummaryText(discovery);
    const resolvedTitle =
      title && title.trim().length > 0 ? title.trim() : defaultTitleFromFilename(staged.originalFilename);

    // 6. Single atomic PostgreSQL transaction for versioning + chunk insertion
    const client = await pool.connect();
    let documentId = '';
    let supersededVersionNumber: number | null = null;

    try {
      await client.query('BEGIN');

      if (replaceDocumentId) {
        const docRes = await client.query<DocumentRow>(
          `SELECT id, user_id, title, canonical_name, active_version_id, created_at, updated_at
           FROM documents
           WHERE id = $1 AND user_id = $2
           FOR UPDATE`,
          [replaceDocumentId, userId]
        );
        const docRow = docRes.rows[0];
        if (!docRow) {
          throw new AppError(404, 'NOT_FOUND', 'Target document not found');
        }
        documentId = docRow.id;
      } else {
        const upsertRes = await client.query<DocumentRow>(
          `INSERT INTO documents (user_id, title, canonical_name)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, canonical_name)
           DO UPDATE SET updated_at = NOW()
           RETURNING id, user_id, title, canonical_name, active_version_id, created_at, updated_at`,
          [userId, resolvedTitle, staged.canonicalName]
        );
        const docRow = upsertRes.rows[0];
        if (!docRow) {
          throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create or lock document record');
        }
        documentId = docRow.id;

        // Acquire FOR UPDATE row lock for concurrency safety
        await client.query(`SELECT id FROM documents WHERE id = $1 AND user_id = $2 FOR UPDATE`, [
          documentId,
          userId,
        ]);
      }

      const versionStatsRes = await client.query<{
        max_ver: number;
        active_ver: number | null;
      }>(
        `SELECT
           COALESCE(MAX(version_number), 0)::int AS max_ver,
           MAX(CASE WHEN is_active THEN version_number ELSE NULL END)::int AS active_ver
         FROM document_versions
         WHERE document_id = $1 AND user_id = $2`,
        [documentId, userId]
      );

      const maxVer = versionStatsRes.rows[0]?.max_ver ?? 0;
      supersededVersionNumber = versionStatsRes.rows[0]?.active_ver ?? null;
      const nextVersionNumber = maxVer + 1;

      // Supersede prior active versions and deactivate their chunks
      await client.query(
        `UPDATE document_versions
         SET is_active = FALSE,
             superseded_at = NOW()
         WHERE document_id = $1 AND user_id = $2 AND is_active = TRUE`,
        [documentId, userId]
      );

      await client.query(
        `UPDATE document_chunks
         SET is_active = FALSE
         WHERE document_id = $1 AND user_id = $2 AND is_active = TRUE`,
        [documentId, userId]
      );

      // Insert new active version
      const newVerRes = await client.query<{ id: string }>(
        `INSERT INTO document_versions (
           document_id, user_id, version_number, is_active, processing_status,
           original_filename, mime_type, file_size_bytes, sha256_hash, storage_path,
           page_count, summary, key_topics, suggested_questions
         )
         VALUES ($1, $2, $3, TRUE, 'ready', $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb)
         RETURNING id`,
        [
          documentId,
          userId,
          nextVersionNumber,
          staged.originalFilename,
          staged.mimeType,
          staged.fileSizeBytes,
          staged.sha256Hash,
          staged.storagePath,
          extraction.pageCount,
          summaryText,
          JSON.stringify(discovery.keyTopics),
          JSON.stringify(discovery.suggestedQuestions),
        ]
      );

      const newVersionId = newVerRes.rows[0]?.id;
      if (!newVersionId) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to insert new document version');
      }

      // Bulk-insert document chunks in batches of 200 inside the transaction
      const CHUNK_SQL_BATCH = 200;
      for (let start = 0; start < chunks.length; start += CHUNK_SQL_BATCH) {
        const chunkSlice = chunks.slice(start, start + CHUNK_SQL_BATCH);
        const valuesPlaceholders: string[] = [];
        const insertParams: unknown[] = [];
        let paramIdx = 1;

        for (let i = 0; i < chunkSlice.length; i++) {
          const chunk = chunkSlice[i];
          const embedding = embeddings[start + i];
          if (!chunk || !embedding) {
            throw new AppError(500, 'INTERNAL_ERROR', 'Chunk or embedding missing during insert');
          }

          valuesPlaceholders.push(
            `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, TRUE, $${paramIdx + 3}, $${paramIdx + 4}::chunk_type, $${paramIdx + 5}, $${paramIdx + 6}, $${paramIdx + 7}, $${paramIdx + 8}, $${paramIdx + 9}, $${paramIdx + 10}::jsonb, $${paramIdx + 11}::vector)`
          );
          insertParams.push(
            documentId,
            newVersionId,
            userId,
            chunk.chunkIndex,
            chunk.chunkType,
            chunk.pageStart,
            chunk.pageEnd,
            chunk.sectionPath,
            chunk.content,
            chunk.tokenCount,
            JSON.stringify({
              ...chunk.metadata,
              usedVisionFallback: extraction.usedVisionFallback,
            }),
            formatPgVector(embedding)
          );
          paramIdx += 12;
        }

        await client.query(
          `INSERT INTO document_chunks (
             document_id, document_version_id, user_id, is_active,
             chunk_index, chunk_type, page_start, page_end, section_path,
             content, token_count, metadata, embedding
           )
           VALUES ${valuesPlaceholders.join(', ')}`,
          insertParams
        );
      }

      // Point parent document to the newly activated version
      await client.query(
        `UPDATE documents
         SET active_version_id = $1,
             title = CASE WHEN $2::text IS NOT NULL THEN $2::text ELSE title END,
             updated_at = NOW()
         WHERE id = $3 AND user_id = $4`,
        [newVersionId, title && title.trim() ? title.trim() : null, documentId, userId]
      );

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    const detail = await getUserDocumentDetail(userId, documentId);
    return {
      document: detail,
      supersededVersionNumber,
      chunksCreated: chunks.length,
    };
  } catch (err) {
    await removeFileSafely(staged.storagePath);
    throw err;
  }
}

export async function listUserDocuments(
  userId: string,
  params: ListDocumentsQuery
): Promise<ListDocumentsResponse> {
  const searchPattern = params.search ? `%${params.search}%` : null;

  const countRes = await query<{ total: number }>(
    `SELECT COUNT(*)::int AS total
     FROM documents d
     INNER JOIN document_versions av
       ON av.id = d.active_version_id AND av.user_id = d.user_id AND av.is_active = TRUE
     WHERE d.user_id = $1
       AND ($2::text IS NULL OR d.title ILIKE $2 OR av.original_filename ILIKE $2)`,
    [userId, searchPattern]
  );
  const total = countRes.rows[0]?.total ?? 0;

  const docsRes = await query<DocumentRow>(
    `SELECT d.id, d.user_id, d.title, d.canonical_name, d.active_version_id, d.created_at, d.updated_at
     FROM documents d
     INNER JOIN document_versions av
       ON av.id = d.active_version_id AND av.user_id = d.user_id AND av.is_active = TRUE
     WHERE d.user_id = $1
       AND ($2::text IS NULL OR d.title ILIKE $2 OR av.original_filename ILIKE $2)
     ORDER BY d.updated_at DESC
     LIMIT $3 OFFSET $4`,
    [userId, searchPattern, params.limit, params.offset]
  );

  if (docsRes.rows.length === 0) {
    return {
      documents: [],
      total,
      limit: params.limit,
      offset: params.offset,
    };
  }

  const docIds = docsRes.rows.map((d) => d.id);
  const versionsRes = await query<DocumentVersionRow>(
    `SELECT
       id, document_id, version_number, is_active, processing_status,
       original_filename, mime_type, file_size_bytes, page_count,
       summary, key_topics, suggested_questions, superseded_at, created_at
     FROM document_versions
     WHERE user_id = $1 AND document_id = ANY($2::uuid[])
     ORDER BY version_number DESC`,
    [userId, docIds]
  );

  const versionsByDoc = new Map<string, DocumentVersionSummaryDto[]>();
  for (const vRow of versionsRes.rows) {
    const list = versionsByDoc.get(vRow.document_id) ?? [];
    list.push(mapVersionRow(vRow));
    versionsByDoc.set(vRow.document_id, list);
  }

  const documents: DocumentDetailDto[] = [];
  for (const doc of docsRes.rows) {
    const versions = versionsByDoc.get(doc.id) ?? [];
    const activeVersion = versions.find((v) => v.isActive) ?? versions[0];
    if (!activeVersion) continue;

    documents.push({
      id: doc.id,
      title: doc.title,
      canonicalName: doc.canonical_name,
      activeVersion,
      versionCount: versions.length,
      versions,
      createdAt: doc.created_at.toISOString(),
      updatedAt: doc.updated_at.toISOString(),
    });
  }

  return {
    documents,
    total,
    limit: params.limit,
    offset: params.offset,
  };
}

export async function getUserDocumentDetail(
  userId: string,
  documentId: string
): Promise<DocumentDetailDto> {
  const docRes = await query<DocumentRow>(
    `SELECT id, user_id, title, canonical_name, active_version_id, created_at, updated_at
     FROM documents
     WHERE id = $1 AND user_id = $2
     LIMIT 1`,
    [documentId, userId]
  );

  const doc = docRes.rows[0];
  if (!doc) {
    throw new AppError(404, 'NOT_FOUND', 'Document not found');
  }

  const versionsRes = await query<DocumentVersionRow>(
    `SELECT
       id, document_id, version_number, is_active, processing_status,
       original_filename, mime_type, file_size_bytes, page_count,
       summary, key_topics, suggested_questions, superseded_at, created_at
     FROM document_versions
     WHERE document_id = $1 AND user_id = $2
     ORDER BY version_number DESC`,
    [documentId, userId]
  );

  const versions = versionsRes.rows.map(mapVersionRow);
  const activeVersion = versions.find((v) => v.isActive) ?? versions[0];
  if (!activeVersion) {
    throw new AppError(404, 'NOT_FOUND', 'Document has no active version');
  }

  return {
    id: doc.id,
    title: doc.title,
    canonicalName: doc.canonical_name,
    activeVersion,
    versionCount: versions.length,
    versions,
    createdAt: doc.created_at.toISOString(),
    updatedAt: doc.updated_at.toISOString(),
  };
}

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

export async function deleteUserDocument(
  userId: string,
  documentId: string
): Promise<DeleteDocumentResponse> {
  const client = await pool.connect();
  let storagePaths: string[] = [];
  let versionsDeleted = 0;
  let chunksDeleted = 0;

  try {
    await client.query('BEGIN');

    const docRes = await client.query<{ id: string }>(
      `SELECT id
       FROM documents
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [documentId, userId]
    );
    if (!docRes.rows[0]) {
      throw new AppError(404, 'NOT_FOUND', 'Document not found');
    }

    const pathsRes = await client.query<{ storage_path: string }>(
      `SELECT storage_path
       FROM document_versions
       WHERE document_id = $1 AND user_id = $2`,
      [documentId, userId]
    );
    storagePaths = pathsRes.rows.map((r) => r.storage_path);

    const chunksRes = await client.query(
      `DELETE FROM document_chunks
       WHERE document_id = $1 AND user_id = $2`,
      [documentId, userId]
    );
    chunksDeleted = chunksRes.rowCount ?? 0;

    const versionsRes = await client.query(
      `DELETE FROM document_versions
       WHERE document_id = $1 AND user_id = $2`,
      [documentId, userId]
    );
    versionsDeleted = versionsRes.rowCount ?? 0;

    await client.query(
      `DELETE FROM documents
       WHERE id = $1 AND user_id = $2`,
      [documentId, userId]
    );

    // Scrub deleted document snippets from historical chat citations owned by this user
    await client.query(
      `UPDATE chat_messages
       SET citations = (
         SELECT COALESCE(
           jsonb_agg(
             CASE
               WHEN elem->>'documentId' = $1 THEN
                 elem || jsonb_build_object(
                   'documentDeleted', true,
                   'quote', '[Document deleted]',
                   'verbatimSnippet', '[Document deleted]'
                 )
               ELSE elem
             END
           ),
           '[]'::jsonb
         )
         FROM jsonb_array_elements(citations) AS elem
       )
       WHERE user_id = $2
         AND citations @> $3::jsonb`,
      [documentId, userId, JSON.stringify([{ documentId }])]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  let filesRemoved = 0;
  for (const filePath of storagePaths) {
    try {
      const safePath = assertSafeStoragePath(filePath);
      await fs.unlink(safePath);
      filesRemoved++;
    } catch (err) {
      if (!isEnoentError(err)) {
        console.warn(`[storage] Failed to delete file ${filePath}:`, err);
      }
    }
  }

  return {
    deletedDocumentId: documentId,
    versionsDeleted,
    chunksDeleted,
    filesRemoved,
  };
}
