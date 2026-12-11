'use client';

import {
  CLOUD_MAX_FILE_SIZE_BYTES,
  DocumentDetailDto,
  MAX_FILE_SIZE_BYTES,
  SUPPORTED_EXTENSIONS,
  UserDto,
} from '@virallens/shared';
import {
  ChevronDown,
  ChevronRight,
  FileSearch,
  FileText,
  History,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import React, { useRef, useState } from 'react';

interface DocumentVaultSidebarProps {
  user: UserDto;
  documents: DocumentDetailDto[];
  selectedDocumentId: string | null;
  uploadingLabel: string | null;
  uploadError: string | null;
  onSelectDocument: (doc: DocumentDetailDto) => void;
  onUploadFile: (file: File, replaceDocumentId?: string) => Promise<void>;
  onRequestDelete: (doc: DocumentDetailDto) => void;
  onLogout: () => Promise<void>;
}

function formatDateShort(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  } catch {
    return iso;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DocumentVaultSidebar({
  user,
  documents,
  selectedDocumentId,
  uploadingLabel,
  uploadError,
  onSelectDocument,
  onUploadFile,
  onRequestDelete,
  onLogout,
}: DocumentVaultSidebarProps) {
  const newUploadInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const [replaceTargetId, setReplaceTargetId] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Record<string, boolean>>({});
  const [localError, setLocalError] = useState<string | null>(null);

  const isCloudUploadLimited =
    process.env.NEXT_PUBLIC_MAX_UPLOAD_MB === '4' ||
    Boolean(process.env.NEXT_PUBLIC_VERCEL_ENV);
  const effectiveMaxBytes = isCloudUploadLimited
    ? CLOUD_MAX_FILE_SIZE_BYTES
    : MAX_FILE_SIZE_BYTES;
  const effectiveMaxLabel = isCloudUploadLimited ? '4 MB' : '25 MB';

  function validateAndDispatch(file: File | undefined, replaceDocumentId?: string) {
    setLocalError(null);
    if (!file) return;

    const lower = file.name.toLowerCase();
    const hasSupportedExt = SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!hasSupportedExt) {
      setLocalError('Unsupported file type. Upload .pdf, .docx, .txt, or .md files.');
      return;
    }
    if (file.size > effectiveMaxBytes) {
      setLocalError(
        isCloudUploadLimited
          ? 'Maximum upload size in cloud demo is 4 MB'
          : 'File exceeds the 25 MB upload limit.'
      );
      return;
    }

    void onUploadFile(file, replaceDocumentId);
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (uploadingLabel) return;
    const dropped = e.dataTransfer.files[0];
    validateAndDispatch(dropped);
  }

  function triggerVersionUpload(docId: string) {
    setReplaceTargetId(docId);
    replaceInputRef.current?.click();
  }

  function toggleHistory(docId: string) {
    setExpandedHistoryIds((prev) => ({
      ...prev,
      [docId]: !prev[docId],
    }));
  }

  const filteredDocs = documents.filter((doc) => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase();
    return (
      doc.title.toLowerCase().includes(q) ||
      doc.activeVersion.originalFilename.toLowerCase().includes(q) ||
      (doc.activeVersion.docType ?? '').toLowerCase().includes(q)
    );
  });

  const activeError = localError ?? uploadError;

  return (
    <aside className="flex h-full flex-col border-r border-slate-200 bg-white">
      {/* User Header */}
      <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white">
            <FileSearch className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-900 leading-tight">ViralLens</p>
            <p className="truncate text-[11px] text-slate-500" title={user.email}>
              {user.email}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void onLogout()}
          title="Sign out"
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
        >
          <LogOut className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Logout</span>
        </button>
      </div>

      {/* Upload Dropzone */}
      <div className="border-b border-slate-200 p-4">
        <input
          ref={newUploadInputRef}
          type="file"
          accept=".pdf,.docx,.txt,.md"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            validateAndDispatch(f);
          }}
        />
        <input
          ref={replaceInputRef}
          type="file"
          accept=".pdf,.docx,.txt,.md"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            const targetId = replaceTargetId ?? undefined;
            e.target.value = '';
            setReplaceTargetId(null);
            validateAndDispatch(f, targetId);
          }}
        />

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            setDragActive(false);
          }}
          onDrop={handleDrop}
          onClick={() => {
            if (!uploadingLabel) newUploadInputRef.current?.click();
          }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !uploadingLabel) {
              e.preventDefault();
              newUploadInputRef.current?.click();
            }
          }}
          className={`cursor-pointer rounded-2xl border-2 border-dashed p-4 text-center transition ${
            dragActive
              ? 'border-indigo-500 bg-indigo-50/70'
              : 'border-slate-200 bg-slate-50/70 hover:border-indigo-300 hover:bg-indigo-50/30'
          }`}
        >
          {uploadingLabel ? (
            <div className="flex flex-col items-center gap-2 py-1">
              <Loader2 className="h-5 w-5 animate-spin text-indigo-600" />
              <p className="text-xs font-medium text-indigo-700">{uploadingLabel}</p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-1.5">
              <UploadCloud className="h-6 w-6 text-indigo-600" />
              <p className="text-xs font-semibold text-slate-800">
                Drop file or click to upload
              </p>
              <p className="text-[11px] text-slate-500">
                PDF, DOCX, TXT, MD · Max {effectiveMaxLabel}
              </p>
            </div>
          )}
        </div>

        {activeError && (
          <div
            role="alert"
            className="mt-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {activeError}
          </div>
        )}
      </div>

      {/* Vault Filter */}
      <div className="px-4 pt-3 pb-2">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Private Vault ({documents.length})
          </span>
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filter documents..."
            className="w-full rounded-xl border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none"
          />
        </div>
      </div>

      {/* Document List */}
      <div className="flex-1 overflow-y-auto px-3 pb-4 space-y-2">
        {filteredDocs.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center text-xs text-slate-500">
            {documents.length === 0
              ? 'No documents yet. Upload a PDF, DOCX, TXT, or MD file to start.'
              : 'No documents match your filter.'}
          </div>
        ) : (
          filteredDocs.map((doc) => {
            const active = doc.activeVersion;
            const isSelected = selectedDocumentId === doc.id;
            const isExpanded = Boolean(expandedHistoryIds[doc.id]);

            return (
              <div
                key={doc.id}
                className={`rounded-2xl border transition ${
                  isSelected
                    ? 'border-indigo-300 bg-indigo-50/40 shadow-sm'
                    : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectDocument(doc)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectDocument(doc);
                    }
                  }}
                  className="cursor-pointer p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2 min-w-0">
                      <FileText
                        className={`mt-0.5 h-4 w-4 shrink-0 ${
                          isSelected ? 'text-indigo-600' : 'text-slate-400'
                        }`}
                      />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-slate-900">
                          {active.originalFilename}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                            v{active.versionNumber}
                          </span>
                          {active.docType && (
                            <span className="truncate max-w-[130px] rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                              {active.docType}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-[10px] text-slate-400">
                          {formatDateShort(active.createdAt)} · {formatBytes(active.fileSizeBytes)}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Quick Actions */}
                <div className="flex items-center justify-between border-t border-slate-100 px-2.5 py-1.5 text-[11px]">
                  <button
                    type="button"
                    disabled={Boolean(uploadingLabel)}
                    onClick={() => triggerVersionUpload(doc.id)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-medium text-slate-600 hover:bg-slate-100 hover:text-indigo-700 disabled:opacity-50"
                    title="Upload a newer version (supersedes current active version)"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>New version</span>
                  </button>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => toggleHistory(doc.id)}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-medium text-slate-600 hover:bg-slate-100"
                      title="Toggle version history"
                    >
                      <History className="h-3 w-3" />
                      <span>{doc.versionCount}</span>
                      {isExpanded ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => onRequestDelete(doc)}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      title="Permanently delete document"
                      aria-label={`Delete ${active.originalFilename}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Version History Accordion */}
                {isExpanded && (
                  <div className="border-t border-slate-100 bg-slate-50/70 px-3 py-2 space-y-1.5 rounded-b-2xl">
                    {doc.versions.map((ver) => (
                      <div
                        key={ver.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-white px-2.5 py-1.5 border border-slate-200/80 text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold text-slate-800">
                              v{ver.versionNumber}
                            </span>
                            {ver.isActive ? (
                              <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                                Active
                              </span>
                            ) : (
                              <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                                Superseded · Excluded from RAG
                              </span>
                            )}
                          </div>
                          <p className="truncate text-[10px] text-slate-400 mt-0.5">
                            {ver.originalFilename} · {formatDateShort(ver.createdAt)}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
