import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import mammoth from 'mammoth';
import { SUPPORTED_EXTENSIONS } from '@virallens/shared';
import { env } from '../config/env';
import { AppError } from '../utils/errors';
import { transcribePdfWithGemini } from './gemini';

export type SupportedExtension = (typeof SUPPORTED_EXTENSIONS)[number];

export interface ExtractionResult {
  markdownText: string;
  pageCount: number;
  usedVisionFallback: boolean;
}

export interface StagedUploadFile {
  storagePath: string;
  originalFilename: string;
  canonicalName: string;
  extension: SupportedExtension;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
}

interface PdfTextItemLike {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

interface PositionedRun {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface VisualLine {
  y: number;
  maxHeight: number;
  runs: PositionedRun[];
}

export function sanitizeFilename(filename: string): string {
  const base = path.basename(filename).trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'document';
}

export function normalizeCanonicalName(filename: string): string {
  return path.basename(filename).trim().toLowerCase();
}

export function resolveStorageRoot(): string {
  return path.resolve(process.cwd(), env.STORAGE_DIR);
}

export function assertSafeStoragePath(targetPath: string): string {
  const root = resolveStorageRoot();
  const resolved = path.resolve(targetPath);
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid storage path');
  }
  return resolved;
}

export function detectExtensionAndValidate(
  originalFilename: string,
  buffer: Buffer
): { extension: SupportedExtension; canonicalMimeType: string } {
  const ext = path.extname(originalFilename).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext as SupportedExtension)) {
    throw new AppError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      `Unsupported file extension "${ext}". Supported types: .pdf, .docx, .txt, .md`
    );
  }

  const extension = ext as SupportedExtension;
  if (buffer.length === 0) {
    throw new AppError(422, 'EXTRACTION_FAILED', 'Uploaded file is empty');
  }

  if (extension === '.pdf') {
    const header = buffer.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
      throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'File does not have a valid PDF signature');
    }
    return { extension, canonicalMimeType: 'application/pdf' };
  }

  if (extension === '.docx') {
    const isZip =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
    if (!isZip) {
      throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'File does not have a valid DOCX archive signature');
    }
    return {
      extension,
      canonicalMimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
  }

  // .txt or .md: reject binary null-byte payloads
  if (buffer.subarray(0, Math.min(buffer.length, 4096)).includes(0)) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Text/Markdown file contains binary bytes');
  }

  return {
    extension,
    canonicalMimeType: extension === '.md' ? 'text/markdown' : 'text/plain',
  };
}

export async function stageUploadedFile(
  userId: string,
  originalFilename: string,
  buffer: Buffer
): Promise<StagedUploadFile> {
  const { extension, canonicalMimeType } = detectExtensionAndValidate(originalFilename, buffer);
  const sanitized = sanitizeFilename(originalFilename);
  const storageRoot = resolveStorageRoot();
  await fs.mkdir(storageRoot, { recursive: true });
  const userDir = assertSafeStoragePath(path.join(storageRoot, userId));
  await fs.mkdir(userDir, { recursive: true });

  const fileName = `${randomUUID()}-${sanitized}`;
  const storagePath = assertSafeStoragePath(path.join(userDir, fileName));
  await fs.writeFile(storagePath, buffer);

  const sha256Hash = createHash('sha256').update(buffer).digest('hex');

  return {
    storagePath,
    originalFilename: path.basename(originalFilename).trim() || sanitized,
    canonicalName: normalizeCanonicalName(originalFilename),
    extension,
    mimeType: canonicalMimeType,
    fileSizeBytes: buffer.length,
    sha256Hash,
  };
}

export async function removeFileSafely(filePath: string): Promise<void> {
  try {
    const safePath = assertSafeStoragePath(filePath);
    await fs.rm(safePath, { force: true });
  } catch (err) {
    console.warn(`[storage] Failed to remove file ${filePath}:`, err);
  }
}

function formatMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount === 0) return '';

  const normalizeRow = (row: string[]): string[] => {
    const padded: string[] = [];
    for (let i = 0; i < colCount; i++) {
      const cell = (row[i] ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
      padded.push(cell);
    }
    return padded;
  };

  const header = normalizeRow(rows[0] ?? []);
  const divider = header.map(() => '---');
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${divider.join(' | ')} |`,
  ];

  for (let i = 1; i < rows.length; i++) {
    const dataRow = normalizeRow(rows[i] ?? []);
    lines.push(`| ${dataRow.join(' | ')} |`);
  }

  return lines.join('\n');
}

function htmlToMarkdown($: cheerio.CheerioAPI, root: cheerio.Cheerio<Element>): string {
  const blocks: string[] = [];

  const processNode = (node: AnyNode): void => {
    if (node.type !== 'tag') return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    const $el = $(el);

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      const text = $el.text().replace(/\s+/g, ' ').trim();
      if (text) {
        blocks.push(`${'#'.repeat(level)} ${text}`);
      }
      return;
    }

    if (tag === 'table') {
      const rows: string[][] = [];
      $el.find('tr').each((_idx, tr) => {
        const cells: string[] = [];
        $(tr)
          .children('th, td')
          .each((_cIdx, cell) => {
            cells.push($(cell).text().replace(/\s+/g, ' ').trim());
          });
        if (cells.length > 0) {
          rows.push(cells);
        }
      });
      const mdTable = formatMarkdownTable(rows);
      if (mdTable) {
        blocks.push(mdTable);
      }
      return;
    }

    if (tag === 'ul' || tag === 'ol') {
      const items: string[] = [];
      $el.children('li').each((idx, li) => {
        const text = $(li).text().replace(/\s+/g, ' ').trim();
        if (text) {
          items.push(tag === 'ol' ? `${idx + 1}. ${text}` : `- ${text}`);
        }
      });
      if (items.length > 0) {
        blocks.push(items.join('\n'));
      }
      return;
    }

    if (tag === 'p' || tag === 'blockquote' || tag === 'pre') {
      const text = $el.text().replace(/\s+/g, ' ').trim();
      if (text) {
        blocks.push(tag === 'blockquote' ? `> ${text}` : text);
      }
      return;
    }

    // Recurse into generic containers (div, section, body, etc.)
    $el.children().each((_idx, child) => {
      processNode(child);
    });
  };

  root.children().each((_idx, child) => {
    processNode(child);
  });

  return blocks.join('\n\n');
}

async function extractDocx(buffer: Buffer): Promise<ExtractionResult> {
  const result = await mammoth.convertToHtml({ buffer });
  const $ = cheerio.load(result.value);
  const body = $('body').first();
  const bodyText = htmlToMarkdown($, body).trim();

  if (!bodyText) {
    throw new AppError(422, 'EXTRACTION_FAILED', 'DOCX file contains no extractable text');
  }

  return {
    markdownText: `[PAGE 1]\n\n${bodyText}`,
    pageCount: 1,
    usedVisionFallback: false,
  };
}

function extractPlainOrMarkdown(buffer: Buffer): ExtractionResult {
  const raw = buffer
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .trim();

  if (!raw) {
    throw new AppError(422, 'EXTRACTION_FAILED', 'Document contains no text');
  }

  return {
    markdownText: `[PAGE 1]\n\n${raw}`,
    pageCount: 1,
    usedVisionFallback: false,
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 10;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted[mid] ?? 10;
}

function clusterRunsIntoLines(runs: PositionedRun[]): VisualLine[] {
  if (runs.length === 0) return [];

  const heights = runs.map((r) => r.height).filter((h) => h > 0);
  const medHeight = median(heights);
  const yTolerance = Math.max(2, medHeight * 0.35);

  const sorted = [...runs].sort((a, b) => {
    if (Math.abs(b.y - a.y) > yTolerance) {
      return b.y - a.y;
    }
    return a.x - b.x;
  });

  const lines: VisualLine[] = [];
  for (const run of sorted) {
    const current = lines[lines.length - 1];
    if (current && Math.abs(current.y - run.y) <= yTolerance) {
      current.runs.push(run);
      current.maxHeight = Math.max(current.maxHeight, run.height);
    } else {
      lines.push({
        y: run.y,
        maxHeight: run.height,
        runs: [run],
      });
    }
  }

  for (const line of lines) {
    line.runs.sort((a, b) => a.x - b.x);
  }

  return lines;
}

interface SegmentedLine {
  line: VisualLine;
  cells: Array<{ x: number; text: string }>;
  isTabularCandidate: boolean;
}

function segmentLineColumns(line: VisualLine, spaceWidth: number): SegmentedLine {
  const gapThreshold = Math.max(10, spaceWidth * 2.4);
  const cells: Array<{ x: number; text: string }> = [];

  for (const run of line.runs) {
    const trimmed = run.text.trim();
    if (!trimmed) continue;

    const prev = cells[cells.length - 1];
    if (!prev) {
      cells.push({ x: run.x, text: trimmed });
      continue;
    }

    const prevRunEnd = findSegmentEndX(line.runs, prev.x, run);
    const gap = run.x - prevRunEnd;
    if (gap > gapThreshold) {
      cells.push({ x: run.x, text: trimmed });
    } else {
      prev.text = `${prev.text} ${trimmed}`;
    }
  }

  return {
    line,
    cells,
    isTabularCandidate: cells.length >= 2,
  };
}

function findSegmentEndX(
  runs: PositionedRun[],
  segmentStartX: number,
  currentRun: PositionedRun
): number {
  let maxEnd = segmentStartX;
  for (const r of runs) {
    if (r === currentRun) break;
    if (r.x >= segmentStartX) {
      maxEnd = Math.max(maxEnd, r.x + Math.max(r.width, r.text.length * 3));
    }
  }
  return maxEnd;
}

function buildColumnAnchors(group: SegmentedLine[]): number[] {
  const allX = group.flatMap((g) => g.cells.map((c) => c.x)).sort((a, b) => a - b);
  const anchors: number[] = [];
  const xTolerance = 18;

  for (const x of allX) {
    const existingIdx = anchors.findIndex((a) => Math.abs(a - x) <= xTolerance);
    if (existingIdx === -1) {
      anchors.push(x);
    }
  }

  return anchors.sort((a, b) => a - b);
}

function reconstructPageMarkdown(
  runs: PositionedRun[]
): { markdown: string; nonWhitespaceChars: number; ambiguousNumericLayout: boolean } {
  const lines = clusterRunsIntoLines(runs);
  if (lines.length === 0) {
    return { markdown: '', nonWhitespaceChars: 0, ambiguousNumericLayout: false };
  }

  const bodyMedianHeight = median(lines.map((l) => l.maxHeight).filter((h) => h > 0));
  const avgCharWidths = runs
    .filter((r) => r.text.trim().length > 0 && r.width > 0)
    .map((r) => r.width / r.text.length);
  const spaceWidth = median(avgCharWidths.length > 0 ? avgCharWidths : [5]);

  const segmented = lines.map((l) => segmentLineColumns(l, spaceWidth));

  // Detect ambiguous multi-column numeric layouts (e.g., complex financial statements)
  let multiColNumericLines = 0;
  let irregularMultiColLines = 0;
  for (let i = 0; i < segmented.length; i++) {
    const seg = segmented[i];
    if (!seg) continue;
    const lineText = seg.cells.map((c) => c.text).join(' ');
    const numericTokens = (lineText.match(/[$€£¥]?-?\d[\d,.]*%?/g) ?? []).length;
    if (seg.isTabularCandidate && numericTokens >= 2) {
      multiColNumericLines++;
      const prev = segmented[i - 1];
      const next = segmented[i + 1];
      const colDiffPrev = prev?.isTabularCandidate ? Math.abs(prev.cells.length - seg.cells.length) : 0;
      const colDiffNext = next?.isTabularCandidate ? Math.abs(next.cells.length - seg.cells.length) : 0;
      if (colDiffPrev >= 2 || colDiffNext >= 2) {
        irregularMultiColLines++;
      }
    }
  }

  const ambiguousNumericLayout =
    multiColNumericLines >= 6 && irregularMultiColLines >= 3;

  const blocks: string[] = [];
  let i = 0;
  while (i < segmented.length) {
    const current = segmented[i];
    if (!current || current.cells.length === 0) {
      i++;
      continue;
    }

    // Group >= 2 consecutive tabular rows into a Markdown table
    if (current.isTabularCandidate && segmented[i + 1]?.isTabularCandidate) {
      const tableGroup: SegmentedLine[] = [current];
      let j = i + 1;
      while (j < segmented.length && segmented[j]?.isTabularCandidate) {
        const candidate = segmented[j];
        if (candidate) {
          tableGroup.push(candidate);
        }
        j++;
      }

      const anchors = buildColumnAnchors(tableGroup);
      if (anchors.length >= 2 && anchors.length <= 12) {
        const rows: string[][] = tableGroup.map((seg) => {
          const row = new Array<string>(anchors.length).fill('');
          for (const cell of seg.cells) {
            let bestIdx = 0;
            let bestDist = Infinity;
            for (let aIdx = 0; aIdx < anchors.length; aIdx++) {
              const dist = Math.abs((anchors[aIdx] ?? 0) - cell.x);
              if (dist < bestDist) {
                bestDist = dist;
                bestIdx = aIdx;
              }
            }
            const existing = row[bestIdx] ?? '';
            row[bestIdx] = existing ? `${existing} ${cell.text}` : cell.text;
          }
          return row;
        });

        const tableMd = formatMarkdownTable(rows);
        if (tableMd) {
          blocks.push(tableMd);
        }
        i = j;
        continue;
      }
    }

    const lineText = current.cells.map((c) => c.text).join(' ').trim();
    if (!lineText) {
      i++;
      continue;
    }

    if (
      current.line.maxHeight >= bodyMedianHeight * 1.18 &&
      lineText.length <= 140 &&
      !lineText.endsWith('.')
    ) {
      const headingLevel = current.line.maxHeight >= bodyMedianHeight * 1.45 ? '#' : '##';
      blocks.push(`${headingLevel} ${lineText}`);
    } else {
      blocks.push(lineText);
    }
    i++;
  }

  const markdown = blocks.join('\n\n').trim();
  const nonWhitespaceChars = markdown.replace(/\s+/g, '').length;
  return { markdown, nonWhitespaceChars, ambiguousNumericLayout };
}

async function extractPdf(buffer: Buffer): Promise<ExtractionResult> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  });

  let doc: Awaited<typeof loadingTask.promise>;
  try {
    doc = await loadingTask.promise;
  } catch (err) {
    await loadingTask.destroy();
    const msg = err instanceof Error ? err.message : 'Unable to parse PDF';
    throw new AppError(422, 'EXTRACTION_FAILED', `Invalid or encrypted PDF: ${msg}`);
  }

  const pageCount = Math.max(1, doc.numPages);
  const pageMarkdowns: string[] = [];
  let hasSparsePage = false;
  let hasComplexNumericLayout = false;

  try {
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();

      const runs: PositionedRun[] = [];
      for (const item of content.items) {
        if (typeof item === 'object' && item !== null && 'str' in item && 'transform' in item) {
          const typed = item as PdfTextItemLike;
          if (typeof typed.str === 'string' && Array.isArray(typed.transform)) {
            runs.push({
              text: typed.str,
              x: Number(typed.transform[4] ?? 0),
              y: Number(typed.transform[5] ?? 0),
              width: Number(typed.width ?? 0),
              height: Number(typed.height ?? 10) || 10,
            });
          }
        }
      }

      const { markdown, nonWhitespaceChars, ambiguousNumericLayout } =
        reconstructPageMarkdown(runs);

      if (nonWhitespaceChars < 80) {
        hasSparsePage = true;
      }
      if (ambiguousNumericLayout) {
        hasComplexNumericLayout = true;
      }

      pageMarkdowns.push(`[PAGE ${pageNum}]\n\n${markdown}`);
    }
  } finally {
    await loadingTask.destroy();
  }

  // Fallback to Gemini multimodal PDF transcription when scanned/sparse OR ambiguous dense numeric layout
  if (hasSparsePage || hasComplexNumericLayout) {
    const reason = hasComplexNumericLayout
      ? 'dense multi-column numeric tables detected'
      : 'sparse selectable text (< 80 chars on at least one page)';
    console.info(`[extractor] Using Gemini PDF transcription fallback (${reason})`);

    const transcribed = await transcribePdfWithGemini(buffer, {
      complexTables: hasComplexNumericLayout,
      pageHint: `${pageCount} pages`,
    });

    const normalizedTranscribed = /\[PAGE\s+\d+\]/i.test(transcribed)
      ? transcribed
      : `[PAGE 1]\n\n${transcribed}`;

    return {
      markdownText: normalizedTranscribed,
      pageCount,
      usedVisionFallback: true,
    };
  }

  const combined = pageMarkdowns.join('\n\n').trim();
  if (combined.replace(/\[PAGE\s+\d+\]/g, '').replace(/\s+/g, '').length === 0) {
    throw new AppError(422, 'EXTRACTION_FAILED', 'PDF contains no extractable text');
  }

  return {
    markdownText: combined,
    pageCount,
    usedVisionFallback: false,
  };
}

export async function extractDocumentMarkdown(
  buffer: Buffer,
  extension: SupportedExtension
): Promise<ExtractionResult> {
  switch (extension) {
    case '.txt':
    case '.md':
      return extractPlainOrMarkdown(buffer);
    case '.docx':
      return extractDocx(buffer);
    case '.pdf':
      return extractPdf(buffer);
  }
}
