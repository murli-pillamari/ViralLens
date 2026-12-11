# ViralLens — Grounded "Chat With Your Documents" RAG Application

A production-grade, multi-tenant **Retrieval-Augmented Generation (RAG)** web application built cleanly from scratch with strict TypeScript, PostgreSQL + `pgvector`, Express, Next.js (App Router), and Google Gemini (`@google/genai`).

---

## Core Capabilities

1. **Multi-Tenant Auth Isolation**: Email/password signup & login (`bcryptjs`, 12 rounds) with HTTP-only JWT cookies. Every SQL and `pgvector` query is scoped by `user_id = req.userId`; unowned resources return `404`.
2. **Layout & Table-Aware Ingestion**: Supports `.pdf`, `.docx`, `.txt`, and `.md` (up to 25 MB). Reconstructs multi-column PDF tables into GitHub-Flavored Markdown tables using `pdfjs-dist` coordinates, with automatic multimodal Gemini transcription fallback for scanned or dense numeric layouts. Table chunks preserve headers/dividers across splits.
3. **Atomic Document Versioning**: Uploading a newer version (by normalized filename or explicit `replaceDocumentId`) extracts, chunks, embeds, and runs auto-discovery *before* atomically flipping prior versions/chunks to `is_active = false` and activating the new version (`is_active = true`) inside a single PostgreSQL transaction.
4. **Auto-Discovery on Upload**: Every uploaded document automatically generates its `docType`, 3 executive summary bullets, 3–5 key topics, and 3 clickable starter questions.
5. **Grounded Q&A & Verifiable Citations**: Embeds queries via `gemini-embedding-001` (`768` dims), applies a calibrated cosine similarity gate (`>= 0.55`) to short-circuit irrelevant queries before LLM generation, generates `[SRC-N]` inline citations via `gemini-3.8-flash` (with `gemini-3.5-flash` fallback), and verifies every citation post-generation against the retrieved active chunks.
6. **Transactional Hard Deletion**: `DELETE /api/documents/:id` permanently deletes all stored files on disk, `documents`, `document_versions`, and `document_chunks` (including all `pgvector` embeddings), and scrubs deleted excerpts from historical chat citations.

---

## System Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                         Next.js 15 Frontend (:3000)                     │
│  /login, /signup, / (Vault Sidebar | Discovery & Chat | Citation Panel) │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTPS / Fetch (credentials: include)
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                     Node.js + Express API (:4000)                       │
│  requireAuth (HTTP-only JWT) ─► routes/{auth,documents,chat}            │
│   ├─ extractor.ts (txt/md/docx mammoth + pdfjs-dist + Gemini Vision)    │
│   ├─ chunker.ts (table-preserving MD chunking, header repeat on split)  │
│   ├─ gemini.ts (@google/genai, 2s->4s->8s backoff, 768-dim batching)    │
│   └─ ragService.ts (pgvector cosine >= 0.55 gate + citation verifier)   │
└──────────────┬────────────────────────────────────────┬─────────────────┘
               │                                        │
               ▼                                        ▼
┌──────────────────────────────┐         ┌────────────────────────────────┐
│ PostgreSQL 16 + pgvector     │         │ Local / Persistent Disk        │
│ - users                      │         │ STORAGE_DIR/<userId>/<uuid>-*  │
│ - documents                  │         └────────────────────────────────┘
│ - document_versions          │
│ - document_chunks (HNSW 768) │
│ - chat_sessions / messages   │
└──────────────────────────────┘
```

### Monorepo Layout

- `/apps/web` — Next.js App Router + Tailwind CSS + `lucide-react` UI
- `/apps/api` — Express REST API, PostgreSQL migrations, ingestion & RAG engine
- `/packages/shared` — Shared TypeScript DTOs, constants (`EMBEDDING_DIMENSIONS = 768`), and Zod validation schemas
- `/docs` — [DB_SCHEMA.md](docs/DB_SCHEMA.md), [API_CONTRACT.md](docs/API_CONTRACT.md), [RAG_PIPELINE.md](docs/RAG_PIPELINE.md)

---

## Quick Start

### 1. One-Command Full-Stack Docker Setup

```bash
cp .env.example .env
# Edit .env and set GEMINI_API_KEY=<your-google-ai-studio-key>

docker-compose up --build
```

- Frontend: `http://localhost:3000`
- Backend API & Healthcheck: `http://localhost:4000/health`
- PostgreSQL + `pgvector`: `localhost:5432` (`api` automatically runs SQL migrations on startup)

### 2. Local Development Workflow

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Add GEMINI_API_KEY in .env

# 3. Start PostgreSQL + pgvector container
docker-compose up -d db

# 4. Run database migrations
npm run db:migrate

# 5. Start API (:4000) and Next.js Web (:3000) in watch mode
npm run dev
```

Useful root scripts:
- `npm run typecheck` — Builds `@virallens/shared` and typechecks `shared`, `api`, `api/scripts`, and `web`
- `npm run build` — Production build across all workspaces
- `npm run db:migrate` — Applies idempotent SQL migrations in `apps/api/src/db/migrations/`
- `npm run verify:e2e` — Runs the automated E2E verification suite against the live API and Postgres

---

## Running the Automated E2E Verification Suite

With PostgreSQL (`db`) and the API server (`http://localhost:4000`) running:

```bash
npm run verify:e2e
```

[apps/api/scripts/e2e-verify.ts](apps/api/scripts/e2e-verify.ts) validates all 6 core requirements end-to-end against live PostgreSQL and Gemini APIs and cleans up temporary test users, rows, and uploaded files afterward:
1. Multi-tenant isolation across `GET`, `DELETE`, and `POST /api/chat`
2. Complex multi-row table extraction and exact numeric Q&A with page citations
3. Version superseding (`v1` `is_active = false`, `v2` `is_active = true`, zero `v1` leakage)
4. Auto-discovery (`3` summary bullets, key topics, `3` starter questions)
5. Grounded refusal on out-of-scope questions (`answered === false`, `citations: []`)
6. Transactional hard deletion (DB cascade + physical file removal + post-delete refusal)

---

## Cloud Deployment Guide

### Backend API & `pgvector` Database (Render / Railway)

A Render blueprint is included at [render.yaml](render.yaml):

1. Provision a PostgreSQL 16+ database with the `pgvector` extension available (Render Postgres, Railway Postgres-pgvector, Neon, or Supabase).
2. Deploy `apps/api` using [apps/api/Dockerfile](apps/api/Dockerfile) (build context `.`, `NODE_ENV=production`), attaching a persistent disk mounted at `/app/apps/api/uploads` for `STORAGE_DIR`.
3. Configure environment variables on the API service:
   - `NODE_ENV=production`
   - `PORT=4000`
   - `DATABASE_URL=<postgres-connection-string>`
   - `JWT_SECRET=<strong-random-32+-char-secret>`
   - `GEMINI_API_KEY=<google-ai-studio-key>`
   - `FRONTEND_URL=https://<your-vercel-domain>.vercel.app`
   - `STORAGE_DIR=/app/apps/api/uploads`

> **Cross-Origin Cookie Configuration**: When `NODE_ENV=production`, the Express API sets JWT auth cookies with `httpOnly: true`, `sameSite: 'none'`, `secure: true`, and `Access-Control-Allow-Credentials: true` for `FRONTEND_URL`. Ensure both frontend and backend use HTTPS in production.

### Frontend Web (Vercel)

1. Import the repository in Vercel and set **Root Directory** to `apps/web` ([apps/web/vercel.json](apps/web/vercel.json) builds `@virallens/shared` followed by `@virallens/web`).
2. Set environment variable:
   - `NEXT_PUBLIC_API_URL=https://<your-api-domain>.onrender.com`
3. Deploy.

---

## Key Engineering Trade-Offs

- **Hybrid Node.js + Gemini Multimodal Extraction vs. Python Sidecars**: Keeping deterministic PDF coordinate clustering (`pdfjs-dist`), DOCX table parsing (`mammoth` + `cheerio`), and Gemini Vision fallback inside one TypeScript codebase avoids managing a separate Python OCR/Unstructured service while still handling complex financial tables and scanned PDFs.
- **Calibrated Cosine Threshold + Post-Generation Verification**: Empirically, `gemini-embedding-001` (`768` dims) scores unrelated sentences around `~0.47`. Setting `SIMILARITY_THRESHOLD = 0.55` eliminates noisy pre-LLM context, while post-generation verification cross-checks every `[SRC-N]` tag and quote against the retrieved active chunk rows—downgrading unverified outputs to explicit refusal.
- **Pre-Transaction Ingestion + Atomic Version Swap**: Extraction, batched embedding (`50` chunks/call), and auto-discovery run *before* opening the PostgreSQL transaction, keeping `FOR UPDATE` locks sub-second and ensuring failed uploads never deactivate an existing healthy version.
- **Partial HNSW Index (`WHERE is_active = TRUE`)**: Superseded chunks are excluded from the HNSW graph entirely, keeping ANN memory compact and preventing stale version traversal.

---

## Known Risks & Production Hardening Roadmap

- **Multi-Instance File Storage**: `STORAGE_DIR` currently uses local/attached disk (`uploads/`). Horizontal scaling across multiple stateless API replicas should migrate binary storage to S3 / Cloudflare R2 with signed URLs and atomic object deletion.
- **Gemini Free-Tier Rate Limits**: Exponential backoff (`2s -> 4s -> 8s`) plus `gemini-3.8-flash` -> `gemini-3.5-flash` fallback absorbs transient `429`/`503` spikes; high-concurrency production workloads should move document ingestion onto a durable job queue (e.g., BullMQ / pg-boss) with SSE/WebSocket progress events.
- **Streaming Answers & Cross-Encoder Reranking**: `POST /api/chat` currently returns structured JSON after full verification; streaming partial tokens via SSE while holding citation badges until post-generation verification completes would improve perceived latency.
- **Automated `document_chunks` Retrieval Calibration**: Adding an evaluation harness over domain-specific PDFs will help tune `SIMILARITY_THRESHOLD` and hybrid RRF weights across varied document lengths.
