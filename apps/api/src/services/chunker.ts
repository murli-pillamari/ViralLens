export interface ChunkDraft {
  chunkIndex: number;
  chunkType: 'prose' | 'table' | 'heading';
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  content: string;
  tokenCount: number;
  metadata: Record<string, unknown>;
}

const TARGET_PROSE_CHARS = 1200;
const MAX_PROSE_CHARS = 1400;
const PROSE_OVERLAP_CHARS = 150;
const MAX_TABLE_CHARS = 2500;

interface ParsedBlock {
  type: 'prose' | 'table';
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null;
  content: string;
}

export function estimateTokenCount(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function isTableRowLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length >= 3;
}

function isTableDividerLine(line: string): boolean {
  const trimmed = line.trim();
  return /^\|(\s*:?-+:?\s*\|)+\s*$/.test(trimmed);
}

function parseBlocksFromMarkdown(markdownText: string): ParsedBlock[] {
  const lines = markdownText.replace(/\r\n/g, '\n').split('\n');
  const blocks: ParsedBlock[] = [];

  let currentPage = 1;
  const headingStack: Array<{ level: number; text: string }> = [];
  let proseLines: string[] = [];
  let prosePageStart = 1;

  const getSectionPath = (): string | null => {
    if (headingStack.length === 0) return null;
    return headingStack.map((h) => h.text).join(' > ');
  };

  const flushProse = (pageEnd: number): void => {
    const joined = proseLines.join('\n').trim();
    proseLines = [];
    if (!joined) return;
    blocks.push({
      type: 'prose',
      pageStart: prosePageStart,
      pageEnd: Math.max(prosePageStart, pageEnd),
      sectionPath: getSectionPath(),
      content: joined,
    });
  };

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? '';
    const trimmed = rawLine.trim();

    // Detect [PAGE N] marker
    const pageMatch = /^\[PAGE\s+(\d+)\]\s*$/i.exec(trimmed);
    if (pageMatch) {
      const nextPage = Math.max(1, Number(pageMatch[1]));
      flushProse(currentPage);
      currentPage = nextPage;
      prosePageStart = nextPage;
      i++;
      continue;
    }

    // Detect Markdown heading (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(trimmed);
    if (headingMatch) {
      flushProse(currentPage);
      const level = headingMatch[1]?.length ?? 1;
      const title = headingMatch[2] ?? '';
      while (headingStack.length > 0 && (headingStack[headingStack.length - 1]?.level ?? 0) >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text: title });
      prosePageStart = currentPage;
      proseLines.push(trimmed);
      i++;
      continue;
    }

    // Detect GFM Markdown table block (header + divider + 0+ data rows)
    const nextLine = lines[i + 1] ?? '';
    if (isTableRowLine(trimmed) && isTableDividerLine(nextLine)) {
      flushProse(currentPage);
      const tableLines: string[] = [trimmed, nextLine.trim()];
      let j = i + 2;
      while (j < lines.length) {
        const candidate = (lines[j] ?? '').trim();
        if (!isTableRowLine(candidate)) break;
        tableLines.push(candidate);
        j++;
      }

      blocks.push({
        type: 'table',
        pageStart: currentPage,
        pageEnd: currentPage,
        sectionPath: getSectionPath(),
        content: tableLines.join('\n'),
      });
      prosePageStart = currentPage;
      i = j;
      continue;
    }

    if (proseLines.length === 0) {
      prosePageStart = currentPage;
    }
    proseLines.push(rawLine);
    i++;
  }

  flushProse(currentPage);
  return blocks;
}

function splitGiantTable(block: ParsedBlock): ChunkDraft[] {
  if (block.content.length <= MAX_TABLE_CHARS) {
    return [
      {
        chunkIndex: 0,
        chunkType: 'table',
        pageStart: block.pageStart,
        pageEnd: block.pageEnd,
        sectionPath: block.sectionPath,
        content: block.content,
        tokenCount: estimateTokenCount(block.content),
        metadata: { splitPart: 1, totalParts: 1 },
      },
    ];
  }

  const rows = block.content.split('\n');
  const headerRow = rows[0] ?? '';
  const dividerRow = rows[1] ?? '';
  const bodyRows = rows.slice(2);
  const headerPrefix = `${headerRow}\n${dividerRow}`;

  const parts: string[] = [];
  let currentRows: string[] = [];
  let currentLen = headerPrefix.length;

  for (const row of bodyRows) {
    const addition = row.length + 1;
    if (currentRows.length > 0 && currentLen + addition > MAX_TABLE_CHARS) {
      parts.push(`${headerPrefix}\n${currentRows.join('\n')}`);
      currentRows = [row];
      currentLen = headerPrefix.length + addition;
    } else {
      currentRows.push(row);
      currentLen += addition;
    }
  }

  if (currentRows.length > 0 || parts.length === 0) {
    parts.push(
      currentRows.length > 0 ? `${headerPrefix}\n${currentRows.join('\n')}` : headerPrefix
    );
  }

  return parts.map((content, idx) => ({
    chunkIndex: 0,
    chunkType: 'table',
    pageStart: block.pageStart,
    pageEnd: block.pageEnd,
    sectionPath: block.sectionPath,
    content,
    tokenCount: estimateTokenCount(content),
    metadata: { splitPart: idx + 1, totalParts: parts.length },
  }));
}

function splitProseText(text: string): string[] {
  if (text.length <= MAX_PROSE_CHARS) {
    return [text];
  }

  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const segments: string[] = [];

  for (const para of paragraphs) {
    if (para.length <= MAX_PROSE_CHARS) {
      segments.push(para);
    } else {
      // Split oversized paragraph on sentence boundaries, then hard-wrap if needed
      const sentences = para.split(/(?<=[.!?])\s+/).filter(Boolean);
      let buf = '';
      for (const sentence of sentences) {
        if (sentence.length > MAX_PROSE_CHARS) {
          if (buf) {
            segments.push(buf);
            buf = '';
          }
          for (let pos = 0; pos < sentence.length; pos += TARGET_PROSE_CHARS) {
            segments.push(sentence.slice(pos, pos + MAX_PROSE_CHARS));
          }
          continue;
        }
        if (buf && buf.length + 1 + sentence.length > MAX_PROSE_CHARS) {
          segments.push(buf);
          buf = sentence;
        } else {
          buf = buf ? `${buf} ${sentence}` : sentence;
        }
      }
      if (buf) {
        segments.push(buf);
      }
    }
  }

  const chunks: string[] = [];
  let current = '';

  for (const seg of segments) {
    if (!current) {
      current = seg;
      continue;
    }
    if (current.length + 2 + seg.length <= TARGET_PROSE_CHARS) {
      current = `${current}\n\n${seg}`;
      continue;
    }
    if (current.length < 400 && current.length + 2 + seg.length <= MAX_PROSE_CHARS) {
      current = `${current}\n\n${seg}`;
      continue;
    }

    chunks.push(current);
    const tail = current.slice(-PROSE_OVERLAP_CHARS).trim();
    const cleanOverlap = tail.replace(/^\S*\s+/, '').trim() || tail;
    if (cleanOverlap && cleanOverlap.length + 2 + seg.length <= MAX_PROSE_CHARS) {
      current = `${cleanOverlap}\n\n${seg}`;
    } else {
      current = seg;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

export function chunkExtractedMarkdown(markdownText: string): ChunkDraft[] {
  const blocks = parseBlocksFromMarkdown(markdownText);
  const drafts: ChunkDraft[] = [];

  let proseBuffer: ParsedBlock[] = [];

  const flushProseBuffer = (): void => {
    if (proseBuffer.length === 0) return;

    // Group contiguous prose blocks sharing the same sectionPath when compact
    let groupContent = '';
    let groupPageStart = proseBuffer[0]?.pageStart ?? 1;
    let groupPageEnd = proseBuffer[0]?.pageEnd ?? 1;
    let groupSection = proseBuffer[0]?.sectionPath ?? null;

    const emitGroup = (): void => {
      const trimmed = groupContent.trim();
      if (!trimmed) return;
      const pieces = splitProseText(trimmed);
      for (const piece of pieces) {
        drafts.push({
          chunkIndex: drafts.length,
          chunkType: 'prose',
          pageStart: groupPageStart,
          pageEnd: groupPageEnd,
          sectionPath: groupSection,
          content: piece,
          tokenCount: estimateTokenCount(piece),
          metadata: {},
        });
      }
    };

    for (const block of proseBuffer) {
      const canMerge =
        groupContent.length > 0 &&
        block.sectionPath === groupSection &&
        groupContent.length + 2 + block.content.length <= TARGET_PROSE_CHARS;

      if (canMerge) {
        groupContent = `${groupContent}\n\n${block.content}`;
        groupPageEnd = Math.max(groupPageEnd, block.pageEnd);
      } else {
        if (groupContent) {
          emitGroup();
        }
        groupContent = block.content;
        groupPageStart = block.pageStart;
        groupPageEnd = block.pageEnd;
        groupSection = block.sectionPath;
      }
    }

    if (groupContent) {
      emitGroup();
    }

    proseBuffer = [];
  };

  for (const block of blocks) {
    if (block.type === 'table') {
      flushProseBuffer();
      const tableChunks = splitGiantTable(block);
      for (const tc of tableChunks) {
        drafts.push({
          ...tc,
          chunkIndex: drafts.length,
        });
      }
    } else {
      proseBuffer.push(block);
    }
  }

  flushProseBuffer();
  return drafts;
}
