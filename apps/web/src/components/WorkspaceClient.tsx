'use client';

import type {
  ChatMessageDto,
  ChatSessionSummaryDto,
  CitationDto,
  DocumentDetailDto,
  UserDto,
} from '@virallens/shared';
import {
  AlertTriangle,
  BookOpenCheck,
  FolderLock,
  Loader2,
  MessageSquare,
  Plus,
  Send,
  ShieldCheck,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiClientError } from '@/lib/api';
import { CitationInspector } from './CitationInspector';
import { DeleteConfirmModal } from './DeleteConfirmModal';
import { DocumentOverviewCard } from './DocumentOverviewCard';
import { DocumentVaultSidebar } from './DocumentVaultSidebar';
import { MarkdownWithCitations } from './MarkdownWithCitations';

type MobilePane = 'vault' | 'chat' | 'inspector';

export function WorkspaceClient() {
  const router = useRouter();
  const [user, setUser] = useState<UserDto | null>(null);
  const [booting, setBooting] = useState(true);

  const [documents, setDocuments] = useState<DocumentDetailDto[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [showOverview, setShowOverview] = useState(true);
  const [scopedToSelected, setScopedToSelected] = useState(false);

  const [uploadingLabel, setUploadingLabel] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<DocumentDetailDto | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [sessions, setSessions] = useState<ChatSessionSummaryDto[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [loadingSession, setLoadingSession] = useState(false);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);

  const [selectedCitation, setSelectedCitation] = useState<CitationDto | null>(null);
  const [mobilePane, setMobilePane] = useState<MobilePane>('chat');

  const threadEndRef = useRef<HTMLDivElement | null>(null);

  const loadWorkspaceData = useCallback(async () => {
    const [docsRes, historyRes] = await Promise.all([
      api.documents.list({ limit: 100 }),
      api.chat.history({ limit: 100 }),
    ]);

    setDocuments(docsRes.documents);
    if (docsRes.documents.length > 0) {
      setSelectedDocId((prev) =>
        prev && docsRes.documents.some((d) => d.id === prev)
          ? prev
          : (docsRes.documents[0]?.id ?? null)
      );
    } else {
      setSelectedDocId(null);
    }

    setSessions(historyRes.sessions);
    setActiveSessionId(historyRes.activeSession?.id ?? null);
    setMessages(historyRes.messages);
  }, []);

  useEffect(() => {
    let active = true;
    api.auth
      .me()
      .then(async (res) => {
        if (!active) return;
        setUser(res.user);
        await loadWorkspaceData();
        if (active) setBooting(false);
      })
      .catch(() => {
        if (active) router.replace('/login');
      });

    return () => {
      active = false;
    };
  }, [loadWorkspaceData, router]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, sending]);

  const selectedDocument =
    documents.find((d) => d.id === selectedDocId) ?? null;

  async function handleLogout() {
    try {
      await api.auth.logout();
    } finally {
      router.replace('/login');
    }
  }

  async function handleUploadFile(file: File, replaceDocumentId?: string) {
    setUploadError(null);
    setUploadingLabel(
      replaceDocumentId
        ? `Indexing new version (${file.name})...`
        : `Extracting & indexing ${file.name}...`
    );

    try {
      const res = await api.documents.upload({
        file,
        ...(replaceDocumentId ? { replaceDocumentId } : {}),
      });

      setDocuments((prev) => {
        const filtered = prev.filter((d) => d.id !== res.document.id);
        return [res.document, ...filtered];
      });
      setSelectedDocId(res.document.id);
      setShowOverview(true);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setUploadError(err.message);
      } else {
        setUploadError('Failed to upload and index document.');
      }
    } finally {
      setUploadingLabel(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    setUploadError(null);

    try {
      await api.documents.delete(deleteTarget.id);
      const deletedId = deleteTarget.id;

      setDocuments((prev) => {
        const remaining = prev.filter((d) => d.id !== deletedId);
        if (selectedDocId === deletedId) {
          setSelectedDocId(remaining[0]?.id ?? null);
          setScopedToSelected(false);
        }
        return remaining;
      });

      // Refresh active session messages so historical citations reflect deletion immediately
      if (activeSessionId) {
        const refreshed = await api.chat.getSessionMessages(activeSessionId);
        setMessages(refreshed.messages);
      }
      if (selectedCitation?.documentId === deletedId) {
        setSelectedCitation((prev) =>
          prev
            ? {
                ...prev,
                documentDeleted: true,
                quote: '[Document deleted]',
                verbatimSnippet: '[Document deleted]',
              }
            : null
        );
      }

      setDeleteTarget(null);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setUploadError(err.message);
      } else {
        setUploadError('Failed to delete document.');
      }
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  }

  async function handleCreateSession() {
    setChatError(null);
    setLoadingSession(true);
    try {
      const res = await api.chat.createSession();
      setSessions((prev) => [res.session, ...prev]);
      setActiveSessionId(res.session.id);
      setMessages([]);
      setSelectedCitation(null);
    } catch (err) {
      setChatError(err instanceof ApiClientError ? err.message : 'Unable to create chat session.');
    } finally {
      setLoadingSession(false);
    }
  }

  async function handleSwitchSession(sessionId: string) {
    if (!sessionId || sessionId === activeSessionId) return;
    setChatError(null);
    setLoadingSession(true);
    try {
      const res = await api.chat.getSessionMessages(sessionId);
      setActiveSessionId(res.session.id);
      setMessages(res.messages);
      setSelectedCitation(null);
    } catch (err) {
      setChatError(err instanceof ApiClientError ? err.message : 'Unable to load chat session.');
    } finally {
      setLoadingSession(false);
    }
  }

  async function submitMessage(questionText: string) {
    const trimmed = questionText.trim();
    if (!trimmed || sending) return;

    setChatError(null);
    setSending(true);
    setDraft('');
    setMobilePane('chat');

    try {
      const res = await api.chat.send({
        message: trimmed,
        ...(activeSessionId ? { sessionId: activeSessionId } : {}),
        ...(scopedToSelected && selectedDocument ? { documentIds: [selectedDocument.id] } : {}),
      });

      setActiveSessionId(res.sessionId);
      setSessions((prev) => {
        const rest = prev.filter((s) => s.id !== res.session.id);
        return [res.session, ...rest];
      });
      setMessages((prev) => [...prev, res.userMessage, res.assistantMessage]);

      if (res.citations[0]) {
        setSelectedCitation(res.citations[0]);
      }
    } catch (err) {
      setDraft(trimmed);
      setChatError(
        err instanceof ApiClientError
          ? err.message
          : 'Failed to generate answer. Please try again.'
      );
    } finally {
      setSending(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitMessage(draft);
    }
  }

  function handleSelectCitation(citation: CitationDto) {
    setSelectedCitation(citation);
    setMobilePane('inspector');
  }

  if (booting || !user) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-slate-50">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="h-7 w-7 animate-spin text-indigo-600" />
          <p className="text-sm text-slate-600">Loading your encrypted document vault...</p>
        </div>
      </main>
    );
  }

  return (
    <div className="flex h-screen flex-col bg-slate-50 overflow-hidden">
      {/* Mobile Pane Switcher */}
      <div className="flex items-center justify-around border-b border-slate-200 bg-white px-2 py-2 lg:hidden">
        <button
          type="button"
          onClick={() => setMobilePane('vault')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
            mobilePane === 'vault'
              ? 'bg-indigo-600 text-white'
              : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <FolderLock className="h-3.5 w-3.5" />
          Vault ({documents.length})
        </button>
        <button
          type="button"
          onClick={() => setMobilePane('chat')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
            mobilePane === 'chat'
              ? 'bg-indigo-600 text-white'
              : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          Chat
        </button>
        <button
          type="button"
          onClick={() => setMobilePane('inspector')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
            mobilePane === 'inspector'
              ? 'bg-indigo-600 text-white'
              : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <BookOpenCheck className="h-3.5 w-3.5" />
          Citation
        </button>
      </div>

      {/* Three-Pane Grid */}
      <div className="flex-1 min-h-0 lg:grid lg:grid-cols-[310px_minmax(0,1fr)_350px]">
        {/* Left Sidebar: Private Document Vault */}
        <div
          className={`h-full min-h-0 ${
            mobilePane === 'vault' ? 'block' : 'hidden lg:block'
          }`}
        >
          <DocumentVaultSidebar
            user={user}
            documents={documents}
            selectedDocumentId={selectedDocId}
            uploadingLabel={uploadingLabel}
            uploadError={uploadError}
            onSelectDocument={(doc) => {
              setSelectedDocId(doc.id);
              setShowOverview(true);
              setMobilePane('chat');
            }}
            onUploadFile={handleUploadFile}
            onRequestDelete={(doc) => setDeleteTarget(doc)}
            onLogout={handleLogout}
          />
        </div>

        {/* Center Pane: Auto-Discovery Banner & Grounded Chat */}
        <main
          className={`flex h-full min-h-0 flex-col bg-slate-50 ${
            mobilePane === 'chat' ? 'flex' : 'hidden lg:flex'
          }`}
        >
          {/* Session Switcher Bar */}
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-5 py-3">
            <div className="flex items-center gap-2 min-w-0">
              <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600" />
              <label htmlFor="session-select" className="sr-only">
                Active conversation
              </label>
              <select
                id="session-select"
                value={activeSessionId ?? ''}
                disabled={loadingSession || sessions.length === 0}
                onChange={(e) => void handleSwitchSession(e.target.value)}
                className="max-w-[260px] truncate rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-800 focus:border-indigo-500 focus:outline-none"
              >
                {sessions.length === 0 ? (
                  <option value="">New conversation</option>
                ) : (
                  sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))
                )}
              </select>
              {loadingSession && <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />}
            </div>

            <div className="flex items-center gap-2">
              {selectedDocument && !showOverview && (
                <button
                  type="button"
                  onClick={() => setShowOverview(true)}
                  className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Show doc overview
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleCreateSession()}
                disabled={loadingSession}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:opacity-60"
              >
                <Plus className="h-3.5 w-3.5" />
                New chat
              </button>
            </div>
          </header>

          {/* Scrollable Overview + Thread */}
          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {selectedDocument && showOverview && (
              <DocumentOverviewCard
                document={selectedDocument}
                scopedToSelected={scopedToSelected}
                onToggleScope={() => setScopedToSelected((v) => !v)}
                onAskQuestion={(q) => void submitMessage(q)}
                onClose={() => setShowOverview(false)}
                disabled={sending}
              />
            )}

            {messages.length === 0 && !sending ? (
              <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-8 text-center">
                <MessageSquare className="mx-auto h-8 w-8 text-slate-300" />
                <h3 className="mt-3 text-sm font-semibold text-slate-800">
                  Ask a question grounded in your active documents
                </h3>
                <p className="mt-1 max-w-md mx-auto text-xs leading-relaxed text-slate-500">
                  {documents.length > 0
                    ? 'Every answer cites exact document versions, page numbers, and verbatim quotes—and refuses to guess if evidence is missing.'
                    : 'Upload a PDF, DOCX, TXT, or MD file in the left sidebar to unlock auto-discovery summaries and verifiable Q&A.'}
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {messages.map((msg) => {
                  if (msg.role === 'user') {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[82%] rounded-2xl rounded-tr-sm bg-indigo-600 px-4 py-2.5 text-sm text-white shadow-sm whitespace-pre-wrap">
                          {msg.content}
                        </div>
                      </div>
                    );
                  }

                  const isRefusal = msg.answered === false || msg.grounded === false;
                  return (
                    <div key={msg.id} className="flex justify-start">
                      <div
                        className={`w-full max-w-[92%] rounded-2xl rounded-tl-sm border px-4 py-3.5 shadow-sm ${
                          isRefusal
                            ? 'border-amber-300 bg-amber-50/90'
                            : 'border-slate-200 bg-white'
                        }`}
                      >
                        {isRefusal ? (
                          <div className="flex items-start gap-2.5">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                            <div>
                              <p className="text-xs font-semibold uppercase tracking-wider text-amber-800">
                                Not found in active documents
                              </p>
                              <p className="mt-1 text-sm text-amber-950">{msg.content}</p>
                            </div>
                          </div>
                        ) : (
                          <MarkdownWithCitations
                            markdown={msg.content}
                            citations={msg.citations}
                            selectedChunkId={selectedCitation?.chunkId ?? null}
                            onSelectCitation={handleSelectCitation}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}

                {sending && (
                  <div className="flex justify-start">
                    <div className="inline-flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-3 text-xs font-medium text-slate-600 shadow-sm">
                      <Loader2 className="h-4 w-4 animate-spin text-indigo-600" />
                      Searching active pgvector chunks and verifying citations...
                    </div>
                  </div>
                )}

                <div ref={threadEndRef} />
              </div>
            )}
          </div>

          {/* Chat Composer */}
          <div className="border-t border-slate-200 bg-white px-5 py-3.5">
            {chatError && (
              <div
                role="alert"
                className="mb-2.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-800"
              >
                {chatError}
              </div>
            )}

            <div className="flex items-end gap-2.5">
              <textarea
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={sending}
                placeholder={
                  scopedToSelected && selectedDocument
                    ? `Ask about ${selectedDocument.activeVersion.originalFilename} (Enter to send)...`
                    : 'Ask anything across your active documents (Enter to send, Shift+Enter for newline)...'
                }
                className="flex-1 resize-none rounded-2xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60"
              />
              <button
                type="button"
                disabled={sending || !draft.trim()}
                onClick={() => void submitMessage(draft)}
                className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-2xl bg-indigo-600 px-4 text-sm font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                <span>Send</span>
              </button>
            </div>
          </div>
        </main>

        {/* Right Panel: Verifiable Citation Inspector */}
        <div
          className={`h-full min-h-0 ${
            mobilePane === 'inspector' ? 'block' : 'hidden lg:block'
          }`}
        >
          <CitationInspector
            citation={selectedCitation}
            onClear={() => setSelectedCitation(null)}
          />
        </div>
      </div>

      {/* Hard Delete Confirmation Modal */}
      {deleteTarget && (
        <DeleteConfirmModal
          documentTitle={deleteTarget.activeVersion.originalFilename}
          versionCount={deleteTarget.versionCount}
          deleting={deleting}
          onCancel={() => {
            if (!deleting) setDeleteTarget(null);
          }}
          onConfirm={() => void handleConfirmDelete()}
        />
      )}
    </div>
  );
}
