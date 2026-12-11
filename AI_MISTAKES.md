# AI Mistakes & Postmortem Log

This file records significant bugs, wrong assumptions, schema/API mismatches, or library issues encountered during development, along with how they were caught and fixed. See `CLAUDE.md` for the entry format.

## 2026-12-11 — `pdfjs-dist` v6 `PDFDocumentProxy` Cleanup Method
- **Context / Task**: Implementing PDF coordinate extraction in `apps/api/src/services/extractor.ts` using `pdfjs-dist` (`6.5.438`).
- **Mistake / Root Cause**: Assumed `PDFDocumentProxy` exposes `doc.destroy()`, matching older `pdfjs-dist` v3/v4 examples. In `pdfjs-dist` v6, `destroy()` lives on `PDFDocumentLoadingTask` (`loadingTask.destroy()`), not on `PDFDocumentProxy`.
- **How Caught**: Caught by strict `npm run typecheck` (`TS2352: Property 'destroy' is missing in type 'PDFDocumentProxy'`).
- **Fix & Prevention**: Removed the manual cast on `import('pdfjs-dist/legacy/build/pdf.mjs')` so TypeScript checks `pdf.d.mts` directly, and called `await loadingTask.destroy()` in `catch` / `finally`.
