import { GoogleGenAI, Type } from '@google/genai';
import { EMBEDDING_DIMENSIONS, GEMINI_EMBEDDING_MODEL } from '@virallens/shared';
import { z } from 'zod';
import { requireGeminiApiKey } from '../config/env';
import { AppError } from '../utils/errors';

const DISCOVERY_MODEL = 'gemini-3.5-flash-lite';
const VISION_FAST_MODEL = 'gemini-3.5-flash-lite';
const VISION_COMPLEX_MODEL = 'gemini-3.8-flash';
const EMBEDDING_BATCH_SIZE = 50;
const RETRY_DELAYS_MS = [2000, 4000, 8000] as const;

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
  const client = new GoogleGenAI({ apiKey });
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
  }
  if (err instanceof Error) {
    if (/\b429\b|RESOURCE_EXHAUSTED/i.test(err.message)) return 429;
    if (/\b503\b|UNAVAILABLE/i.test(err.message)) return 503;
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

  const response = await withGeminiRetry(`transcribePdfWithGemini(${model})`, () =>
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

  const text = response.text?.trim();
  if (!text) {
    throw new AppError(422, 'EXTRACTION_FAILED', 'Gemini PDF transcription returned empty output');
  }
  return text;
}
