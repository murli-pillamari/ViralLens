import { GoogleGenAI, Type } from '@google/genai';
import {
  EMBEDDING_DIMENSIONS,
  GEMINI_CHAT_FALLBACK_MODEL,
  GEMINI_CHAT_MODEL,
  GEMINI_EMBEDDING_MODEL,
} from '@virallens/shared';
import { z } from 'zod';
import { requireGeminiApiKey } from '../config/env';
import { AppError } from '../utils/errors';

const DISCOVERY_MODEL = 'gemini-3.5-flash-lite';
const VISION_FAST_MODEL = 'gemini-3.5-flash-lite';
const VISION_COMPLEX_MODEL = GEMINI_CHAT_MODEL;
const RAG_CHAT_MODEL = GEMINI_CHAT_MODEL;
const EMBEDDING_BATCH_SIZE = 50;
const RETRY_DELAYS_MS = [2000, 4000, 8000] as const;

export interface GroundedSourceBlock {
  sourceTag: string;
  documentId: string;
  versionId: string;
  filename: string;
  versionNumber: number;
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  content: string;
}

export interface GroundedLlmRawResponse {
  answered: boolean;
  answerMarkdown: string;
  citations: Array<{
    sourceTag: string;
    quote: string;
  }>;
}

const GroundedLlmResponseSchema = z.object({
  answered: z.boolean(),
  answerMarkdown: z.string().trim().min(1),
  citations: z.array(
    z.object({
      sourceTag: z.string().trim().min(1),
      quote: z.string().trim().min(1).max(600),
    })
  ),
});

export interface DocumentDiscoveryResult {
  docType: string;
  summaryBullets: [string, string, string];
  keyTopics: string[];
  suggestedQuestions: [string, string, string];
}

const DocumentDiscoverySchema = z.object({
  docType: z.string().trim().min(2).max(100),
  summaryBullets: z.array(z.string().trim().min(5).max(500)).min(3).max(5),
  keyTopics: z.array(z.string().trim().min(2).max(80)).min(3).max(6),
  suggestedQuestions: z.array(z.string().trim().min(5).max(300)).min(3).max(5),
});

let cachedClient: { apiKey: string; client: GoogleGenAI } | null = null;

function getGeminiClient(): GoogleGenAI {
  const apiKey = requireGeminiApiKey();
  if (cachedClient && cachedClient.apiKey === apiKey) {
    return cachedClient.client;
  }
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: { timeout: 20_000 },
  });
  cachedClient = { apiKey, client };
  return client;
}

function getHttpStatusFromError(err: unknown): number | null {
  if (typeof err === 'object' && err !== null) {
    if ('status' in err && typeof (err as { status?: unknown }).status === 'number') {
      return (err as { status: number }).status;
    }
    if ('statusCode' in err && typeof (err as { statusCode?: unknown }).statusCode === 'number') {
      return (err as { statusCode: number }).statusCode;
    }
    if ('name' in err && (err as { name?: unknown }).name === 'AbortError') {
      return 503;
    }
  }
  if (err instanceof Error) {
    if (/\b429\b|RESOURCE_EXHAUSTED/i.test(err.message)) return 429;
    if (/\b503\b|UNAVAILABLE|timeout|aborted/i.test(err.message)) return 503;
  }
  return null;
}

function isRetryableStatus(status: number | null): boolean {
  return status === 429 || status === 503;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withGeminiRetry<T>(
  operationName: string,
  fn: () => Promise<T>
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const status = getHttpStatusFromError(err);

      if (isRetryableStatus(status) && attempt < RETRY_DELAYS_MS.length) {
        const delayMs = RETRY_DELAYS_MS[attempt] ?? 8000;
        console.warn(
          `[gemini] ${operationName} hit HTTP ${status}; retrying in ${delayMs}ms (attempt ${attempt + 1}/${RETRY_DELAYS_MS.length})`
        );
        await sleep(delayMs);
        continue;
      }

      if (status === 429) {
        throw new AppError(
          429,
          'RATE_LIMITED',
          `Gemini rate limit exceeded during ${operationName}. Please retry shortly.`
        );
      }

      const detail = err instanceof Error ? err.message : 'Unknown upstream error';
      throw new AppError(
        502,
        'UPSTREAM_LLM_ERROR',
        `Gemini request failed during ${operationName}: ${detail}`
      );
    }
  }

  const detail = lastError instanceof Error ? lastError.message : 'Unknown upstream error';
  throw new AppError(502, 'UPSTREAM_LLM_ERROR', `Gemini ${operationName} failed: ${detail}`);
}

function assertVectorDimensions(values: number[] | undefined, context: string): number[] {
  if (!values || values.length !== EMBEDDING_DIMENSIONS) {
    throw new AppError(
      502,
      'UPSTREAM_LLM_ERROR',
      `Invalid embedding vector dimension in ${context}: expected ${EMBEDDING_DIMENSIONS}, got ${values?.length ?? 0}`
    );
  }
  return values;
}

export async function embedDocumentChunks(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  const ai = getGeminiClient();
  const allEmbeddings: number[][] = [];

  for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(start, start + EMBEDDING_BATCH_SIZE);
    const response = await withGeminiRetry(`embedDocumentChunks[${start}..${start + batch.length}]`, () =>
      ai.models.embedContent({
        model: GEMINI_EMBEDDING_MODEL,
        contents: batch,
        config: {
          taskType: 'RETRIEVAL_DOCUMENT',
          outputDimensionality: EMBEDDING_DIMENSIONS,
        },
      })
    );

    const embeddings = response.embeddings ?? [];
    if (embeddings.length !== batch.length) {
      throw new AppError(
        502,
        'UPSTREAM_LLM_ERROR',
        `Embedding count mismatch: sent ${batch.length} chunks, received ${embeddings.length}`
      );
    }

    for (let i = 0; i < embeddings.length; i++) {
      const vec = assertVectorDimensions(embeddings[i]?.values, `chunk batch item ${start + i}`);
      allEmbeddings.push(vec);
    }
  }

  return allEmbeddings;
}

export async function embedQuery(queryText: string): Promise<number[]> {
  const trimmed = queryText.trim();
  if (!trimmed) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Query text cannot be empty');
  }

  const ai = getGeminiClient();
  const response = await withGeminiRetry('embedQuery', () =>
    ai.models.embedContent({
      model: GEMINI_EMBEDDING_MODEL,
      contents: [trimmed],
      config: {
        taskType: 'RETRIEVAL_QUERY',
        outputDimensionality: EMBEDDING_DIMENSIONS,
      },
    })
  );

  const first = response.embeddings?.[0];
  return assertVectorDimensions(first?.values, 'embedQuery');
}

function buildDiscoverySample(markdownText: string): string {
  const maxChars = 30_000;
  if (markdownText.length <= maxChars) {
    return markdownText;
  }
  const head = markdownText.slice(0, 18_000);
  const midStart = Math.floor(markdownText.length / 2) - 3_000;
  const middle = markdownText.slice(Math.max(18_000, midStart), Math.max(18_000, midStart) + 6_000);
  const tail = markdownText.slice(-6_000);
  return `${head}\n\n[... middle excerpt ...]\n\n${middle}\n\n[... end excerpt ...]\n\n${tail}`;
}

export async function generateDocumentDiscovery(
  markdownText: string,
  filename: string
): Promise<DocumentDiscoveryResult> {
  const ai = getGeminiClient();
  const sample = buildDiscoverySample(markdownText);

  const response = await withGeminiRetry('generateDocumentDiscovery', () =>
    ai.models.generateContent({
      model: DISCOVERY_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: [
                `Analyze the following extracted document ("${filename}") and produce structured discovery metadata.`,
                'Rules:',
                '1. docType: concise category label (e.g., "Financial Report", "Technical Spec", "Policy Document", "Contract", "Research Paper").',
                '2. summaryBullets: exactly 3 concise, factual executive summary bullets grounded strictly in the document text.',
                '3. keyTopics: 3 to 5 specific topic tags.',
                '4. suggestedQuestions: exactly 3 specific, concrete starter questions that can be answered directly from this document.',
                '',
                '--- DOCUMENT CONTENT ---',
                sample,
              ].join('\n'),
            },
          ],
        },
      ],
      config: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            docType: { type: Type.STRING },
            summaryBullets: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            keyTopics: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            suggestedQuestions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: ['docType', 'summaryBullets', 'keyTopics', 'suggestedQuestions'],
        },
      },
    })
  );

  const rawText = response.text?.trim();
  if (!rawText) {
    throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Gemini returned an empty discovery response');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Gemini discovery response was not valid JSON');
  }

  const validated = DocumentDiscoverySchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new AppError(
      502,
      'UPSTREAM_LLM_ERROR',
      'Gemini discovery response failed schema validation'
    );
  }

  const [b1, b2, b3] = validated.data.summaryBullets;
  const [q1, q2, q3] = validated.data.suggestedQuestions;
  if (!b1 || !b2 || !b3 || !q1 || !q2 || !q3) {
    throw new AppError(
      502,
      'UPSTREAM_LLM_ERROR',
      'Gemini discovery response returned fewer than 3 bullets or questions'
    );
  }

  return {
    docType: validated.data.docType,
    summaryBullets: [b1, b2, b3],
    keyTopics: validated.data.keyTopics.slice(0, 5),
    suggestedQuestions: [q1, q2, q3],
  };
}

export async function transcribePdfWithGemini(
  pdfBuffer: Buffer,
  options: { complexTables: boolean; pageHint?: string | undefined }
): Promise<string> {
  const ai = getGeminiClient();
  const model = options.complexTables ? VISION_COMPLEX_MODEL : VISION_FAST_MODEL;
  const base64Pdf = pdfBuffer.toString('base64');

  const promptLines = [
    'Transcribe the attached PDF document verbatim into clean Markdown.',
    'STRICT REQUIREMENTS:',
    '1. Prefix every page with an exact marker on its own line: [PAGE N] (e.g., [PAGE 1], [PAGE 2], ...).',
    '2. Preserve all headings as Markdown headings (#, ##, ###).',
    '3. Preserve ALL tables using GitHub-Flavored Markdown pipe tables (| Col 1 | Col 2 | and | --- | --- |).',
    '4. Transcribe every number, unit, percentage, date, row label, and column header VERBATIM. Never summarize, round, paraphrase, or omit any rows or columns.',
    '5. Output only the transcribed Markdown with [PAGE N] markers and no commentary.',
  ];
  if (options.pageHint) {
    promptLines.push(`Focus carefully on preserving multi-column layout and numeric tables (${options.pageHint}).`);
  }

  const response = await (async () => {
    try {
      return await withGeminiRetry(`transcribePdfWithGemini(${model})`, () =>
        ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'application/pdf',
                    data: base64Pdf,
                  },
                },
                {
                  text: promptLines.join('\n'),
                },
              ],
            },
          ],
          config: {
            temperature: 0,
          },
        })
      );
    } catch (err) {
      if (
        options.complexTables &&
        err instanceof AppError &&
        (err.statusCode === 502 || err.statusCode === 429)
      ) {
        console.warn(
          `[gemini] ${model} unavailable for PDF transcription; falling back to ${GEMINI_CHAT_FALLBACK_MODEL}`
        );
        return await withGeminiRetry(
          `transcribePdfWithGemini(${GEMINI_CHAT_FALLBACK_MODEL})`,
          () =>
            ai.models.generateContent({
              model: GEMINI_CHAT_FALLBACK_MODEL,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'application/pdf',
                        data: base64Pdf,
                      },
                    },
                    {
                      text: promptLines.join('\n'),
                    },
                  ],
                },
              ],
              config: {
                temperature: 0,
              },
            })
        );
      }
      throw err;
    }
  })();

  const text = response.text?.trim();
  if (!text) {
    throw new AppError(422, 'EXTRACTION_FAILED', 'Gemini PDF transcription returned empty output');
  }
  return text;
}

export async function generateGroundedAnswer(
  question: string,
  sources: GroundedSourceBlock[]
): Promise<GroundedLlmRawResponse> {
  const ai = getGeminiClient();

  const formattedSources = sources
    .map((s) =>
      [
        `${s.sourceTag}`,
        `documentId: ${s.documentId}`,
        `versionId: ${s.versionId}`,
        `filename: ${s.filename} (v${s.versionNumber})`,
        `pages: ${s.pageStart === s.pageEnd ? String(s.pageStart) : `${s.pageStart}-${s.pageEnd}`}`,
        `section: ${s.sectionPath ?? 'N/A'}`,
        `content:`,
        s.content,
      ].join('\n')
    )
    .join('\n\n---\n\n');

  const systemInstruction = [
    'You are a strict closed-world document Q&A assistant.',
    'RULES:',
    '1. Answer ONLY using facts explicitly present in the provided [SRC-N] source blocks below. NEVER use outside knowledge, prior training data, assumptions, or extrapolation.',
    '2. Include inline citation tags like [SRC-1] or [SRC-2] immediately after every factual claim in answerMarkdown.',
    '3. For every citation in the citations array, provide the exact sourceTag (e.g. "[SRC-1]") and a verbatim quote copied directly from that source block.',
    '4. If the provided sources do NOT contain enough explicit evidence to answer the question accurately, you MUST set answered to false, set answerMarkdown to "I couldn\'t find an answer to that in your active documents.", and set citations to [].',
    '5. Never fabricate source tags, numbers, dates, or quotes.',
  ].join('\n');

  const runChatModel = (modelName: string) =>
    withGeminiRetry(`generateGroundedAnswer(${modelName})`, () =>
      ai.models.generateContent({
        model: modelName,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: [
                  '--- RETRIEVED ACTIVE SOURCES ---',
                  formattedSources,
                  '',
                  '--- USER QUESTION ---',
                  question,
                ].join('\n'),
              },
            ],
          },
        ],
        config: {
          systemInstruction,
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              answered: { type: Type.BOOLEAN },
              answerMarkdown: { type: Type.STRING },
              citations: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    sourceTag: { type: Type.STRING },
                    quote: { type: Type.STRING },
                  },
                  required: ['sourceTag', 'quote'],
                },
              },
            },
            required: ['answered', 'answerMarkdown', 'citations'],
          },
        },
      })
    );

  let response: Awaited<ReturnType<typeof runChatModel>>;
  try {
    response = await runChatModel(RAG_CHAT_MODEL);
  } catch (err) {
    if (err instanceof AppError && (err.statusCode === 502 || err.statusCode === 429)) {
      console.warn(
        `[gemini] ${RAG_CHAT_MODEL} unavailable after retries; falling back to ${GEMINI_CHAT_FALLBACK_MODEL}`
      );
      response = await runChatModel(GEMINI_CHAT_FALLBACK_MODEL);
    } else {
      throw err;
    }
  }

  const rawText = response.text?.trim();
  if (!rawText) {
    throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Gemini returned an empty chat response');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Gemini chat response was not valid JSON');
  }

  const validated = GroundedLlmResponseSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new AppError(502, 'UPSTREAM_LLM_ERROR', 'Gemini chat response failed schema validation');
  }

  return validated.data;
}
