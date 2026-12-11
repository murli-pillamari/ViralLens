# AI Mistakes & Postmortem Log

This file records significant bugs, wrong assumptions, schema/API mismatches, or library issues encountered during development, along with how they were caught and fixed. See `CLAUDE.md` for the entry format.

## 2026-12-11 — `pdfjs-dist` v6 `PDFDocumentProxy` Cleanup Method
- **Context / Task**: Implementing PDF coordinate extraction in `apps/api/src/services/extractor.ts` using `pdfjs-dist` (`6.5.438`).
- **Mistake / Root Cause**: Assumed `PDFDocumentProxy` exposes `doc.destroy()`, matching older `pdfjs-dist` v3/v4 examples. In `pdfjs-dist` v6, `destroy()` lives on `PDFDocumentLoadingTask` (`loadingTask.destroy()`), not on `PDFDocumentProxy`.
- **How Caught**: Caught by strict `npm run typecheck` (`TS2352: Property 'destroy' is missing in type 'PDFDocumentProxy'`).
- **Fix & Prevention**: Removed the manual cast on `import('pdfjs-dist/legacy/build/pdf.mjs')` so TypeScript checks `pdf.d.mts` directly, and called `await loadingTask.destroy()` in `catch` / `finally`.

## 2026-12-11 — Gemini Model Availability & 503 Fallback Resilience
- **Context / Task**: Grounded RAG generation (`generateGroundedAnswer`) and shared constants (`GEMINI_CHAT_MODEL`).
- **Mistake / Root Cause**: `packages/shared/src/constants.ts` initially defined `GEMINI_CHAT_MODEL = 'gemini-2.5-flash'` (which returns HTTP `404 NOT_FOUND` for this API key), and `gemini-3.8-flash` experienced sustained HTTP `503 UNAVAILABLE` high-demand spikes during live E2E testing after exhausting `2s -> 4s -> 8s` retries.
- **How Caught**: Caught during live Stage 4 E2E testing (`verify_stage4_e2e.mjs`) and confirmed via `ai.models.generateContent` model availability checks.
- **Fix & Prevention**: Updated `GEMINI_CHAT_MODEL` to `'gemini-3.8-flash'`, added `GEMINI_CHAT_FALLBACK_MODEL = 'gemini-3.5-flash'`, and wrapped `generateGroundedAnswer` and complex PDF transcription so transient `429`/`503` saturation on `gemini-3.8-flash` after retries falls back cleanly to `gemini-3.5-flash`.

## 2026-12-11 — `gemini-embedding-001` Cosine Threshold Calibration & SDK Timeout
- **Context / Task**: Stage 4 RAG relevance gate (`ragService.ts`) and Gemini HTTP client (`gemini.ts`).
- **Mistake / Root Cause**: (1) Used an uncalibrated `SIMILARITY_THRESHOLD = 0.40`; empirically, `gemini-embedding-001` (`768` dims) scores completely unrelated queries (e.g., `"What is the CEO's favorite coffee?"` vs a financial report) around `0.474`, allowing noise past the pre-LLM gate. (2) `GoogleGenAI` had no `httpOptions.timeout`, causing stalled `gemini-3.8-flash` requests under high load to hang >90s instead of triggering fallback.
- **How Caught**: Measured cosine similarity directly with `gemini-embedding-001` (`0.721` relevant vs `0.474` unrelated) and observed `task-353` stalling >90s during live Stage 4 E2E testing.
- **Fix & Prevention**: Calibrated `SIMILARITY_THRESHOLD` to `0.55` in `ragService.ts` and configured `httpOptions: { timeout: 20_000 }` on `GoogleGenAI` in `gemini.ts` with `AbortError`/timeout mapped to retryable `503` + `gemini-3.5-flash` fallback.
