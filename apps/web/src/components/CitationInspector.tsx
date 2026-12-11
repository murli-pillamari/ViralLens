'use client';

import type { CitationDto } from '@virallens/shared';
import {
  AlertTriangle,
  BookOpenCheck,
  FileText,
  Layers,
  Quote,
  Sparkles,
  X,
} from 'lucide-react';

interface CitationInspectorProps {
  citation: CitationDto | null;
  onClear: () => void;
}

export function CitationInspector({ citation, onClear }: CitationInspectorProps) {
  if (!citation) {
    return (
      <aside className="flex h-full flex-col justify-between border-l border-slate-200 bg-white p-5">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
            <BookOpenCheck className="h-4 w-4 text-indigo-600" />
            Citation Inspector
          </div>
          <div className="mt-8 rounded-2xl border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
            <Quote className="mx-auto h-8 w-8 text-slate-300" />
            <p className="mt-3 text-sm font-medium text-slate-700">No citation selected</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              Click any inline citation pill such as{' '}
              <span className="font-mono font-medium text-indigo-600">[1] report.pdf · p.2</span>{' '}
              in an answer to inspect the exact document version, page number, and verbatim quote.
            </p>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-600">
          <div className="flex items-center gap-1.5 font-semibold text-slate-800">
            <Sparkles className="h-3.5 w-3.5 text-indigo-600" />
            Verifiable Grounding
          </div>
          <p className="mt-1 leading-relaxed">
            Every citation is checked post-generation against active{' '}
            <code className="font-mono text-[11px]">pgvector</code> chunks owned by your account.
          </p>
        </div>
      </aside>
    );
  }

  const pageLabel =
    citation.pageStart === citation.pageEnd
      ? `Page ${citation.pageStart}`
      : `Pages ${citation.pageStart}–${citation.pageEnd}`;

  return (
    <aside className="flex h-full flex-col border-l border-slate-200 bg-white">
      <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-600">
          <BookOpenCheck className="h-4 w-4 text-indigo-600" />
          Citation Inspector
        </div>
        <button
          type="button"
          onClick={onClear}
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          aria-label="Clear selected citation"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {citation.documentDeleted && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 text-xs text-amber-900">
            <div className="flex items-center gap-2 font-semibold">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              Source Document Permanently Deleted
            </div>
            <p className="mt-1 leading-relaxed text-amber-800">
              This historical citation references a document whose binary file, database record, and
              vector embeddings were hard-deleted from your vault.
            </p>
          </div>
        )}

        <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2.5 min-w-0">
              <FileText className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 break-words">
                  {citation.filename}
                </p>
                {citation.documentTitle !== citation.filename && (
                  <p className="text-xs text-slate-500 truncate">{citation.documentTitle}</p>
                )}
              </div>
            </div>
            <span className="shrink-0 rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-semibold text-indigo-700">
              v{citation.versionNumber}
            </span>
          </div>

          <div className="flex flex-wrap gap-2 pt-1 text-xs">
            <span className="inline-flex items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-medium text-slate-700">
              {pageLabel}
            </span>
            <span className="inline-flex items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-mono text-[11px] text-slate-600">
              {citation.sourceTag}
            </span>
            {citation.similarityScore > 0 && (
              <span className="inline-flex items-center rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-medium text-emerald-700">
                {Math.round(citation.similarityScore * 100)}% vector match
              </span>
            )}
          </div>

          {citation.sectionPath && (
            <div className="flex items-start gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
              <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
              <span className="break-words">{citation.sectionPath}</span>
            </div>
          )}
        </div>

        <div>
          <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">
            <Quote className="h-3.5 w-3.5 text-indigo-600" />
            Verified Verbatim Excerpt
          </div>
          <blockquote className="rounded-2xl border-l-4 border-indigo-500 bg-indigo-50/50 p-4 text-sm leading-relaxed text-slate-800 whitespace-pre-wrap break-words font-normal">
            {citation.quote || citation.verbatimSnippet}
          </blockquote>
        </div>
      </div>
    </aside>
  );
}
