'use client';

import type { CitationDto } from '@virallens/shared';
import { AlertTriangle, FileText } from 'lucide-react';
import React from 'react';

interface MarkdownWithCitationsProps {
  markdown: string;
  citations: CitationDto[];
  selectedChunkId: string | null;
  onSelectCitation: (citation: CitationDto) => void;
}

function buildCitationLookup(citations: CitationDto[]): Map<string, { citation: CitationDto; index: number }> {
  const map = new Map<string, { citation: CitationDto; index: number }>();
  citations.forEach((c, idx) => {
    const normalized = c.sourceTag.trim().toUpperCase();
    if (!map.has(normalized)) {
      map.set(normalized, { citation: c, index: idx + 1 });
    }
    const bare = normalized.replace(/^\[|\]$/g, '');
    if (!map.has(bare)) {
      map.set(bare, { citation: c, index: idx + 1 });
    }
  });
  return map;
}

function formatPageLabel(c: CitationDto): string {
  return c.pageStart === c.pageEnd ? `p.${c.pageStart}` : `p.${c.pageStart}–${c.pageEnd}`;
}

function renderInlineSegments(
  text: string,
  citationLookup: Map<string, { citation: CitationDto; index: number }>,
  selectedChunkId: string | null,
  onSelectCitation: (citation: CitationDto) => void,
  keyPrefix: string
): React.ReactNode[] {
  // Split on [SRC-N], **bold**, and `code`
  const tokenRegex = /(\[SRC-\d+\]|\*\*[^*]+\*\*|`[^`]+`)/gi;
  const parts = text.split(tokenRegex);

  return parts.map((part, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (!part) return null;

    if (/^\[SRC-\d+\]$/i.test(part)) {
      const entry = citationLookup.get(part.toUpperCase());
      if (!entry) {
        return (
          <span
            key={key}
            className="mx-0.5 inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-500"
          >
            {part}
          </span>
        );
      }
      const { citation, index } = entry;
      const isSelected = selectedChunkId === citation.chunkId;
      return (
        <button
          key={key}
          type="button"
          onClick={() => onSelectCitation(citation)}
          title={`Inspect ${citation.filename} (${formatPageLabel(citation)})`}
          className={`mx-0.5 inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition ${
            isSelected
              ? 'border-indigo-500 bg-indigo-600 text-white shadow-sm'
              : citation.documentDeleted
                ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:border-indigo-300 hover:bg-indigo-100'
          }`}
        >
          <span className="font-semibold">[{index}]</span>
          <span className="max-w-[140px] truncate">{citation.filename}</span>
          <span className="opacity-80">· {formatPageLabel(citation)}</span>
        </button>
      );
    }

    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={key} className="font-semibold text-slate-900">
          {part.slice(2, -2)}
        </strong>
      );
    }

    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code
          key={key}
          className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[12px] text-slate-800"
        >
          {part.slice(1, -1)}
        </code>
      );
    }

    return <React.Fragment key={key}>{part}</React.Fragment>;
  });
}

function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length >= 3;
}

function isTableDivider(line: string): boolean {
  return /^\|(\s*:?-+:?\s*\|)+\s*$/.test(line.trim());
}

function parsePipeCells(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.slice(1, -1);
  return inner.split('|').map((c) => c.trim());
}

export function MarkdownWithCitations({
  markdown,
  citations,
  selectedChunkId,
  onSelectCitation,
}: MarkdownWithCitationsProps) {
  const citationLookup = buildCitationLookup(citations);
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const elements: React.ReactNode[] = [];

  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      i++; // closing fence
      elements.push(
        <pre
          key={`block-${blockKey++}`}
          className="my-2 overflow-x-auto rounded-xl bg-slate-900 p-3 text-xs text-slate-100"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // GFM pipe table
    const nextLine = lines[i + 1] ?? '';
    if (isTableRow(trimmed) && isTableDivider(nextLine)) {
      const headers = parsePipeCells(trimmed);
      const bodyRows: string[][] = [];
      i += 2;
      while (i < lines.length && isTableRow(lines[i] ?? '')) {
        bodyRows.push(parsePipeCells(lines[i] ?? ''));
        i++;
      }

      elements.push(
        <div
          key={`block-${blockKey++}`}
          className="my-3 overflow-x-auto rounded-xl border border-slate-200 bg-white"
        >
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50">
              <tr>
                {headers.map((h, hIdx) => (
                  <th
                    key={hIdx}
                    className="whitespace-nowrap px-3 py-2 font-semibold text-slate-700"
                  >
                    {renderInlineSegments(
                      h,
                      citationLookup,
                      selectedChunkId,
                      onSelectCitation,
                      `th-${blockKey}-${hIdx}`
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {bodyRows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-slate-50/70">
                  {headers.map((_h, cIdx) => (
                    <td key={cIdx} className="whitespace-nowrap px-3 py-2 text-slate-700">
                      {renderInlineSegments(
                        row[cIdx] ?? '',
                        citationLookup,
                        selectedChunkId,
                        onSelectCitation,
                        `td-${blockKey}-${rIdx}-${cIdx}`
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]?.length ?? 2;
      const content = headingMatch[2] ?? '';
      const cls =
        level === 1
          ? 'mt-3 mb-1.5 text-base font-bold text-slate-900'
          : level === 2
            ? 'mt-2.5 mb-1 text-sm font-bold text-slate-900'
            : 'mt-2 mb-1 text-sm font-semibold text-slate-800';
      elements.push(
        <div key={`block-${blockKey++}`} className={cls}>
          {renderInlineSegments(
            content,
            citationLookup,
            selectedChunkId,
            onSelectCitation,
            `h-${blockKey}`
          )}
        </div>
      );
      i++;
      continue;
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^[-*]\s+/, ''));
        i++;
      }
      elements.push(
        <ul key={`block-${blockKey++}`} className="my-1.5 list-disc space-y-1 pl-5 text-sm leading-relaxed text-slate-700">
          {items.map((item, idx) => (
            <li key={idx}>
              {renderInlineSegments(
                item,
                citationLookup,
                selectedChunkId,
                onSelectCitation,
                `ul-${blockKey}-${idx}`
              )}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
        items.push((lines[i] ?? '').trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      elements.push(
        <ol key={`block-${blockKey++}`} className="my-1.5 list-decimal space-y-1 pl-5 text-sm leading-relaxed text-slate-700">
          {items.map((item, idx) => (
            <li key={idx}>
              {renderInlineSegments(
                item,
                citationLookup,
                selectedChunkId,
                onSelectCitation,
                `ol-${blockKey}-${idx}`
              )}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph (consume consecutive non-empty non-special lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? '').trim();
      if (
        !cur ||
        cur.startsWith('```') ||
        /^#{1,4}\s+/.test(cur) ||
        /^[-*]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        (isTableRow(cur) && isTableDivider(lines[i + 1] ?? ''))
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }

    elements.push(
      <p key={`block-${blockKey++}`} className="my-1.5 text-sm leading-relaxed text-slate-700">
        {renderInlineSegments(
          paraLines.join(' '),
          citationLookup,
          selectedChunkId,
          onSelectCitation,
          `p-${blockKey}`
        )}
      </p>
    );
  }

  return (
    <div>
      {elements}

      {citations.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2.5">
          <span className="text-[11px] font-medium text-slate-400">Sources:</span>
          {citations.map((c, idx) => {
            const isSelected = selectedChunkId === c.chunkId;
            return (
              <button
                key={`${c.chunkId}-${idx}`}
                type="button"
                onClick={() => onSelectCitation(c)}
                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                  isSelected
                    ? 'border-indigo-500 bg-indigo-600 text-white'
                    : c.documentDeleted
                      ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                      : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-indigo-200 hover:bg-indigo-50 hover:text-indigo-700'
                }`}
              >
                {c.documentDeleted ? (
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                ) : (
                  <FileText className="h-3 w-3 shrink-0" />
                )}
                <span>
                  [{idx + 1}] {c.filename} (v{c.versionNumber}) · {formatPageLabel(c)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
