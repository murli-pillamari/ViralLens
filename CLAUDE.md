# CLAUDE.md — Engineering Rules, Architecture & Guardrails

This document defines the mandatory architecture, TypeScript rules, security invariants, and workflow conventions for the **ViralLens** "Chat With Your Documents" RAG application. All contributors and AI coding agents must follow these rules strictly.

---

## 1. Repository & Monorepo Structure

```text
/
├── CLAUDE.md                   # This file — architecture rules & invariants
├── AI_MISTAKES.md              # Append-only log of AI bugs, wrong assumptions & fixes
├── docker-compose.yml          # PostgreSQL 16 + pgvector orchestration
├── package.json                # Root npm workspaces & orchestration scripts
├── tsconfig.base.json          # Shared strict TypeScript compiler options
├── docs/
│   ├── DB_SCHEMA.md            # PostgreSQL + pgvector schema, indexes, cascades
│   ├── API_CONTRACT.md         # Express REST endpoints & TS request/response types
│   └── RAG_PIPELINE.md         # Extraction, chunking, versioning, retrieval & grounding
├── packages/
│   └── shared/                 # Shared TypeScript interfaces, error codes & constants
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── index.ts
│           ├── types.ts        # API DTOs, Citation, Document, Chat types
│           └── constants.ts    # Limits, MIME types, embedding dimensions
└── apps/
    ├── api/                    # Node.js + Express + TypeScript backend
    │   ├── package.json
    │   ├── tsconfig.json
    │   ├── storage/            # Local uploaded files (gitignored; scoped by userId)
    │   └── src/
    │       ├── index.ts        # Server entrypoint
    │       ├── app.ts          # Express app setup & middleware chain
    │       ├── config/         # Env validation (Zod) & DB pool
    │       ├── db/             # SQL migrations & typed query helpers
    │       ├── middleware/     # Auth guard, error handler, upload validation
    │       ├── routes/         # auth, documents, chat Express routers
    │       ├── services/       # Business logic (auth, documents, rag, llm, storage)
    │       └── utils/          # Path safety, hashing, token estimation
    └── web/                    # Next.js (App Router) + Tailwind CSS + TS frontend
        ├── package.json
        ├── tsconfig.json
        └── src/
            ├── app/            # App Router pages & layouts
            ├── components/     # UI components (upload, doc viewer, chat, citations)
            └── lib/            # Typed API client & auth state helpers
```

### Architectural Boundaries
- **Clean Build**: No pre-built RAG/SaaS templates or boilerplate starter kits. All auth, ingestion, chunking, retrieval, and UI code is authored cleanly in-repo.
- **Route -> Service -> Repository**:
  - Express route handlers (`apps/api/src/routes/`) only parse/validate HTTP input, invoke services, and format HTTP responses.
  - Business logic and transaction orchestration live in `apps/api/src/services/`.
  - Parameterized SQL queries live in `apps/api/src/db/` using explicit column projections (no `SELECT *` in production queries).
- **Shared Contracts**: Request/response DTOs and shared constants live in `packages/shared` so `apps/web` and `apps/api` cannot drift.

---

## 2. TypeScript Strictness Rules

Every `tsconfig.json` (`tsconfig.base.json`, `packages/shared`, `apps/api`, `apps/web`) must inherit strict settings:

- `"strict": true`
- `"noUncheckedIndexedAccess": true`
- `"noImplicitOverride": true`
- `"noFallthroughCasesInSwitch": true`
- `"exactOptionalPropertyTypes": true`
- `"forceConsistentCasingInFileNames": true`
- `"isolatedModules": true`

### Coding Standards
- **Zero `any`**: Never use `any`. Use `unknown` at system boundaries (JSON parsing, HTTP bodies, LLM tool/JSON outputs, DB rows) and narrow via Zod schemas or type guards.
- **No non-null assertions (`!`)** in production code unless immediately preceded by an explicit invariant guard; prefer early returns or helper assertions.
- **No silent catches**: Never swallow errors with empty `catch {}`. Log structured error context and return/throw typed application errors.
- **Parameterized SQL only**: Never interpolate user input or dynamic identifiers into SQL strings. Use `$1, $2, ...` placeholders with `pg`.

---

## 3. Non-Negotiable Security & Data Invariants

1. **Strict Tenant Isolation (`userId`)**:
   - Every authenticated endpoint must extract `userId` exclusively from the verified JWT/session (`req.auth.userId`), **never** from request body, query params, or path params.
   - Every SQL `SELECT`, `UPDATE`, and `DELETE` on tenant-owned tables (`documents`, `document_versions`, `document_chunks`, `chat_sessions`, `chat_messages`) **must** include `WHERE user_id = $userId` (even when querying by primary key `id`).
   - Return `404 Not Found` (not `403`) when a requested resource does not exist or belongs to another user, to prevent resource ID enumeration.
2. **Active Version Isolation (`is_active = TRUE`)**:
   - Every RAG retrieval query (vector similarity and full-text search) on `document_chunks` **must** include `user_id = $userId AND is_active = TRUE`.
   - Superseded versions (`is_active = FALSE`) must never appear in retrieval candidates, citations, or default document listings.
3. **Atomic Version Superseding**:
   - Uploading a new version of an existing document must complete extraction, chunking, embedding, and auto-discovery **before** running a single PostgreSQL transaction (`BEGIN ... COMMIT`) that marks the prior version and its chunks `is_active = FALSE` and activates the new version and its chunks `is_active = TRUE`.
   - A failed upload/extraction must never deactivate a currently active version.
4. **Hard Deletion Completeness**:
   - `DELETE /api/documents/:id` (scoped by `user_id`) must delete:
     1. All stored binary files on disk for every version of that document.
     2. The `documents` row, cascading immediately to all `document_versions` and `document_chunks` (including all vector embeddings).
   - Never use soft-delete flags (`deleted_at`) for user-initiated document deletion.
5. **Groundedness & Verifiable Citations**:
   - Every assistant answer must cite exact `documentId`, `documentTitle`, `pageNumber`, and a verbatim snippet verified against the retrieved active chunk text.
   - If no active chunks pass the similarity/relevance threshold, or if the retrieved context does not support the answer, the assistant must explicitly refuse to answer rather than guessing or using prior LLM parametric memory.
6. **File Upload & Path Safety**:
   - Validate file extensions, MIME types, magic bytes (where applicable), and max upload size (`MAX_FILE_SIZE_BYTES`) before processing.
   - Never construct filesystem paths from raw `originalname`. Store files under `<UPLOAD_DIR>/<userId>/<versionId>/<sanitizedUuidFilename>` and verify resolved paths stay inside `UPLOAD_DIR`.
7. **Authentication & Secrets**:
   - Passwords must be hashed using `argon2` or `bcrypt` (cost >= 12). Never log passwords, JWT secrets, API keys, or raw tokens.
   - Environment variables must be validated at startup; fail fast if `DATABASE_URL`, `JWT_SECRET`, or LLM/embedding provider credentials are missing.

---

## 4. Command Conventions

All standard commands must work from the repository root via npm workspaces:

- `npm run dev` — Starts PostgreSQL (if needed via Docker or assumes `docker compose up -d`), `apps/api` in watch mode, and `apps/web` Next.js dev server.
- `npm run build` — Builds `packages/shared`, `apps/api`, and `apps/web` cleanly for production.
- `npm run typecheck` — Runs `tsc --noEmit` across all workspaces (`packages/shared`, `apps/api`, `apps/web`).
- `npm run lint` — Runs ESLint across all workspaces.
- `npm test` — Runs unit and integration tests across workspaces.
- `npm run db:migrate` — Applies SQL migrations in `apps/api/src/db/migrations/` to PostgreSQL.
- `npm run verify:e2e` — Runs the automated end-to-end verification suite (`apps/api/scripts/e2e-verify.ts`) against the running API and PostgreSQL database.

---

## 5. Self-Correction & `AI_MISTAKES.md` Policy

Whenever an AI assistant (or engineer) makes a **significant bug, wrong assumption, schema/API mismatch, or broken library usage**, and we catch and fix it, you **must** append an entry to `AI_MISTAKES.md` at the repository root using this format:

```markdown
## YYYY-MM-DD — Short Title
- **Context / Task**: What was being built or changed.
- **Mistake / Root Cause**: What went wrong (e.g., wrong assumption about pgvector filter behavior, incorrect library API, missing `userId` scope).
- **How Caught**: How the bug or mismatch was detected (typecheck, test failure, manual review, runtime error).
- **Fix & Prevention**: Exact change made and the rule/check added to prevent recurrence.
```

Do not delete previous entries from `AI_MISTAKES.md`. Treat it as a living engineering postmortem log.
