'use client';

import type { DocumentDetailDto } from '@virallens/shared';
import { Sparkles, Tag, MessageSquarePlus, FileText, X } from 'lucide-react';

interface DocumentOverviewCardProps {
  document: DocumentDetailDto;
  scopedToSelected: boolean;
  onToggleScope: () => void;
  onAskQuestion: (question: string) => void;
  onClose: () => void;
  disabled: boolean;
}

export function DocumentOverviewCard({
  document,
  scopedToSelected,
  onToggleScope,
  onAskQuestion,
  onClose,
  disabled,
}: DocumentOverviewCardProps) {
  const active = document.activeVersion;
  const bullets =
    active.summaryBullets && active.summaryBullets.length > 0
      ? active.summaryBullets
      : active.summary
        ? active.summary
            .split('\n')
            .map((l) => l.replace(/^[•*-]\s*/, '').trim())
            .filter((l) => l && !/^\[.+\]$/.test(l))
        : [];

  return (
    <section className="rounded-2xl border border-indigo-200/80 bg-gradient-to-br from-white via-white to-indigo-50/40 p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-indigo-700">
            <FileText className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-slate-900 truncate">{document.title}</h2>
              <span className="rounded-full bg-indigo-600 px-2 py-0.5 text-[11px] font-semibold text-white">
                v{active.versionNumber}
              </span>
              {active.docType && (
                <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                  <Sparkles className="h-3 w-3 text-indigo-600" />
                  {active.docType}
                </span>
              )}
              <span className="text-[11px] text-slate-500">
                {active.pageCount} {active.pageCount === 1 ? 'page' : 'pages'}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500 truncate">{active.originalFilename}</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onToggleScope}
            className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
              scopedToSelected
                ? 'border-indigo-500 bg-indigo-600 text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            {scopedToSelected ? 'Scoped: This doc only' : 'Scope: All active docs'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            aria-label="Collapse document overview"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {bullets.length > 0 && (
        <ul className="mt-3 space-y-1.5 text-xs leading-relaxed text-slate-700">
          {bullets.map((bullet, idx) => (
            <li key={idx} className="flex items-start gap-2">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-500" />
              <span>{bullet}</span>
            </li>
          ))}
        </ul>
      )}

      {active.keyTopics.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Tag className="h-3 w-3 text-slate-400" />
          {active.keyTopics.map((topic, idx) => (
            <span
              key={idx}
              className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600"
            >
              {topic}
            </span>
          ))}
        </div>
      )}

      {active.suggestedQuestions.length > 0 && (
        <div className="mt-3 border-t border-indigo-100 pt-3">
          <p className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            <MessageSquarePlus className="h-3.5 w-3.5 text-indigo-600" />
            Suggested starter questions
          </p>
          <div className="flex flex-wrap gap-2">
            {active.suggestedQuestions.map((question, idx) => (
              <button
                key={idx}
                type="button"
                disabled={disabled}
                onClick={() => onAskQuestion(question)}
                className="rounded-xl border border-indigo-200 bg-white px-3 py-1.5 text-left text-xs font-medium text-indigo-700 transition hover:border-indigo-300 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {question}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
