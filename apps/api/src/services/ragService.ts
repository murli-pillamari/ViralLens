import { CitationDto, EMBEDDING_DIMENSIONS } from '@virallens/shared';
import { pool, query } from '../db/pool';
import { AppError } from '../utils/errors';
import { embedQuery, generateGroundedAnswer, GroundedSourceBlock } from './gemini';

export const SIMILARITY_THRESHOLD = 0.55;
export const TOP_K_RETRIEVAL = 8;
export const REFUSAL_MESSAGE = "I couldn't find an answer to that in your active documents.";

interface RetrievedChunkRow {
  chunk_id: string;
  document_id: string;
  document_version_id: string;
  document_title: string;
  filename: string;
  version_number: number;
  page_start: number;
  page_end: number;
  section_path: string | null;
  content: string;
  similarity: number;
  lexical_rank: number;
}

export interface RagAnswerResult {
  answered: boolean;
  answerMarkdown: string;
  citations: CitationDto[];
  refusalReason: string | null;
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
      throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Query embedding contains non-finite numbers');
    }
    return v;
  });
  return `[${safeNums.join(',')}]`;
}

function normalizeSourceTag(tag: string): string {
  const trimmed = tag.trim().toUpperCase();
  const match = /SRC[-_\s]?(\d+)/.exec(trimmed);
  if (match?.[1]) {
    return `[SRC-${match[1]}]`;
  }
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed : `[${trimmed}]`;
}

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isQuoteSupportedByChunk(quote: string, chunkContent: string): boolean {
  const normQuote = normalizeForMatch(quote);
  const normChunk = normalizeForMatch(chunkContent);
  if (!normQuote || !normChunk) return false;
  if (normChunk.includes(normQuote)) return true;

  // Allow minor punctuation/ellipse trimming if >= 70% of quote tokens appear in chunk
  const quoteTokens = normQuote.split(' ').filter((t) => t.length >= 2);
  if (quoteTokens.length === 0) return false;
  let hits = 0;
  for (const token of quoteTokens) {
    if (normChunk.includes(token)) {
      hits++;
    }
  }
  return hits / quoteTokens.length >= 0.7;
}

export async function answerQuestionWithRag(
  userId: string,
  question: string,
  documentIds?: string[]
): Promise<RagAnswerResult> {
  let scopedDocIds: string[] | null = null;
  if (documentIds && documentIds.length > 0) {
    const uniqueDocIds = Array.from(new Set(documentIds));
    const ownedRes = await query<{ id: string }>(
      `SELECT id FROM documents WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, uniqueDocIds]
    );
    if (ownedRes.rows.length !== uniqueDocIds.length) {
      throw new AppError(404, 'NOT_FOUND', 'One or more requested documents were not found');
    }
    scopedDocIds = uniqueDocIds;
  }

  // 1. Embed query with gemini-embedding-001 (RETRIEVAL_QUERY, 768 dims)
  const queryVec = await embedQuery(question);
  const queryVecLiteral = formatPgVector(queryVec);

  // 2. Tenant- & active-version-scoped pgvector retrieval
  const client = await pool.connect();
  let retrievedRows: RetrievedChunkRow[] = [];
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL hnsw.ef_search = 100');

    const sqlRes = await client.query<RetrievedChunkRow>(
      `SELECT
         c.id AS chunk_id,
         c.document_id,
         c.document_version_id,
         d.title AS document_title,
         dv.original_filename AS filename,
         dv.version_number,
         c.page_start,
         c.page_end,
         c.section_path,
         c.content,
         (1 - (c.embedding <=> $1::vector))::float8 AS similarity,
         CASE
           WHEN c.search_tsv @@ websearch_to_tsquery('english', $3)
             THEN ts_rank_cd(c.search_tsv, websearch_to_tsquery('english', $3))::float8
           ELSE 0
         END AS lexical_rank
       FROM document_chunks c
       INNER JOIN document_versions dv ON dv.id = c.document_version_id
       INNER JOIN documents d ON d.id = c.document_id
       WHERE d.user_id = $2
         AND dv.user_id = $2
         AND c.user_id = $2
         AND dv.is_active = TRUE
         AND c.is_active = TRUE
         AND ($4::uuid[] IS NULL OR d.id = ANY($4::uuid[]))
       ORDER BY c.embedding <=> $1::vector ASC
       LIMIT $5`,
      [queryVecLiteral, userId, question, scopedDocIds, TOP_K_RETRIEVAL]
    );
    retrievedRows = sqlRes.rows;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // 3. Hallucination & relevance gate using raw cosine similarity
  const qualifying = retrievedRows
    .filter((row) => row.similarity >= SIMILARITY_THRESHOLD)
    .sort((a, b) => {
      const scoreA = a.similarity + Math.min(0.03, a.lexical_rank * 0.03);
      const scoreB = b.similarity + Math.min(0.03, b.lexical_rank * 0.03);
      return scoreB - scoreA;
    });

  if (qualifying.length === 0) {
    return {
      answered: false,
      answerMarkdown: REFUSAL_MESSAGE,
      citations: [],
      refusalReason: 'NO_RELEVANT_ACTIVE_CHUNKS',
    };
  }

  // 4. Numbered source blocks & map for post-generation verification
  const sourceMap = new Map<string, RetrievedChunkRow>();
  const sourceBlocks: GroundedSourceBlock[] = qualifying.map((row, idx) => {
    const sourceTag = `[SRC-${idx + 1}]`;
    sourceMap.set(sourceTag, row);
    return {
      sourceTag,
      documentId: row.document_id,
      versionId: row.document_version_id,
      filename: row.filename,
      versionNumber: row.version_number,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      sectionPath: row.section_path,
      content: row.content,
    };
  });

  // 5. Generate strictly grounded JSON answer via gemini-3.8-flash
  const llmResult = await generateGroundedAnswer(question, sourceBlocks);

  if (!llmResult.answered) {
    return {
      answered: false,
      answerMarkdown: REFUSAL_MESSAGE,
      citations: [],
      refusalReason: 'INSUFFICIENT_EVIDENCE',
    };
  }

  // 6. Post-generation citation verification
  const verifiedCitations: CitationDto[] = [];
  const seenKeys = new Set<string>();

  for (const rawCit of llmResult.citations) {
    const normalizedTag = normalizeSourceTag(rawCit.sourceTag);
    const matchedChunk = sourceMap.get(normalizedTag);
    if (!matchedChunk) {
      continue; // Drop fabricated or unretrieved sourceTag
    }

    const cleanQuote = rawCit.quote.trim();
    if (!cleanQuote || !isQuoteSupportedByChunk(cleanQuote, matchedChunk.content)) {
      continue; // Drop ungrounded quote
    }

    const dedupeKey = `${normalizedTag}::${cleanQuote}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    verifiedCitations.push({
      sourceTag: normalizedTag,
      documentId: matchedChunk.document_id,
      versionId: matchedChunk.document_version_id,
      documentVersionId: matchedChunk.document_version_id,
      filename: matchedChunk.filename,
      documentTitle: matchedChunk.document_title,
      versionNumber: matchedChunk.version_number,
      chunkId: matchedChunk.chunk_id,
      pageStart: matchedChunk.page_start,
      pageEnd: matchedChunk.page_end,
      sectionPath: matchedChunk.section_path,
      quote: cleanQuote,
      verbatimSnippet: cleanQuote,
      similarityScore: Number(matchedChunk.similarity.toFixed(4)),
    });
  }

  if (verifiedCitations.length === 0) {
    return {
      answered: false,
      answerMarkdown: REFUSAL_MESSAGE,
      citations: [],
      refusalReason: 'UNVERIFIED_CITATIONS',
    };
  }

  return {
    answered: true,
    answerMarkdown: llmResult.answerMarkdown,
    citations: verifiedCitations,
    refusalReason: null,
  };
}
