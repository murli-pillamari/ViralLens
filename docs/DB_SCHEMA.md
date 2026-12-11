# Database Schema — PostgreSQL + `pgvector`

This document defines the complete relational and vector database schema for **ViralLens**, including table definitions, constraints, indexing strategy, tenant isolation guarantees, version lifecycle invariants, and cascade hard-delete behavior.

---

## 1. Engine & Extensions

- **PostgreSQL**: `16+` via Docker image `pgvector/pgvector:pg16`
- **Extensions**:
  - `vector` (`pgvector` >= `0.7.0`, ideally `0.8.0+` for `hnsw.iterative_scan`)
  - `pgcrypto` (for `gen_random_uuid()` fallback compatibility if needed, though PG 13+ provides `gen_random_uuid()` natively)

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
```

> **Embedding Dimension Invariant**: `EMBEDDING_DIMENSIONS` is fixed at `768` (matching Google Gemini `gemini-embedding-001` configured with `outputDimensionality: 768`). Application code must assert `embedding.length === 768` before any DB write or vector query.

---

## 2. Entity-Relationship Overview

```text
users (1) ──────────< (N) documents (logical document group)
  │                        │
  │                        └──< (N) document_versions (immutable file versions; <= 1 active)
  │                                      │
  │                                      └──< (N) document_chunks (vector(768) + tsvector)
  │
  └──< (N) chat_sessions
             │
             └──< (N) chat_messages (citations JSONB)
```

### Why `documents` + `document_versions` (Instead of a Single Flat Table)
1. **Stable Logical Identity**: `GET /api/documents/:id` and `DELETE /api/documents/:id` always refer to a stable `documents.id` across v1, v2, v3 uploads.
2. **Database-Enforced Single Active Version**: A partial unique index on `document_versions (document_id) WHERE is_active = TRUE` makes it impossible—even under concurrent uploads—for two versions of the same document to be active simultaneously.
3. **Complete Hard Deletion**: Deleting one row in `documents` (scoped by `user_id`) atomically cascades to **all** versions and **all** vector chunks for that document, preventing orphaned or resurrected stale versions.

---

## 3. Complete SQL DDL

### 3.1 `users`
Stores authenticated tenant accounts. Emails are normalized to lowercase in application code and enforced case-insensitively via a unique functional index.

```sql
CREATE TABLE users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           TEXT NOT NULL,
    password_hash   TEXT NOT NULL,
    full_name       TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX ux_users_email_lower ON users (LOWER(email));
```

---

### 3.2 `documents`
Represents a logical document owned by a single user. Uploading a newer version of the same document (matched either by explicit `documentId` or by `(user_id, canonical_name)`) attaches a new `document_versions` row to this parent record.

```sql
CREATE TABLE documents (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title               TEXT NOT NULL,
    canonical_name      TEXT NOT NULL,
    active_version_id   UUID NULL, -- FK added after document_versions is created
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevents duplicate logical documents with the same normalized filename per user
CREATE UNIQUE INDEX ux_documents_user_canonical_name
    ON documents (user_id, canonical_name);

CREATE INDEX idx_documents_user_updated
    ON documents (user_id, updated_at DESC);
```

---

### 3.3 `document_versions`
Stores every uploaded file version, its disk storage pointer, extraction status, and auto-discovery metadata (`summary`, `key_topics`, `suggested_questions`).

```sql
CREATE TYPE document_processing_status AS ENUM (
    'processing',
    'ready',
    'failed'
);

CREATE TABLE document_versions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    version_number          INTEGER NOT NULL CHECK (version_number >= 1),
    is_active               BOOLEAN NOT NULL DEFAULT FALSE,
    processing_status       document_processing_status NOT NULL DEFAULT 'processing',
    error_message           TEXT NULL,

    -- File metadata
    original_filename       TEXT NOT NULL,
    mime_type               TEXT NOT NULL,
    file_size_bytes         BIGINT NOT NULL CHECK (file_size_bytes > 0),
    sha256_hash             TEXT NOT NULL,
    storage_path            TEXT NOT NULL,
    page_count              INTEGER NOT NULL DEFAULT 1 CHECK (page_count >= 1),

    -- Auto-discovery metadata (populated before version activation)
    summary                 TEXT NULL,
    key_topics              JSONB NOT NULL DEFAULT '[]'::jsonb,
    suggested_questions     JSONB NOT NULL DEFAULT '[]'::jsonb,

    superseded_at           TIMESTAMPTZ NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_document_versions_doc_ver UNIQUE (document_id, version_number)
);

-- Link documents.active_version_id with ON DELETE SET NULL to avoid circular delete deadlocks
ALTER TABLE documents
    ADD CONSTRAINT fk_documents_active_version
    FOREIGN KEY (active_version_id)
    REFERENCES document_versions(id)
    ON DELETE SET NULL;

-- CRITICAL INVARIANT: At most ONE active version per logical document
CREATE UNIQUE INDEX ux_document_versions_one_active
    ON document_versions (document_id)
    WHERE is_active = TRUE;

-- Fast tenant-scoped active version lookups
CREATE INDEX idx_document_versions_user_active
    ON document_versions (user_id, is_active, created_at DESC);

CREATE INDEX idx_document_versions_document_ver
    ON document_versions (document_id, version_number DESC);
```

---

### 3.4 `document_chunks`
Stores extracted prose and table-preserving Markdown chunks, page/section metadata, full-text search vectors, and `pgvector` embeddings.

`user_id` and `is_active` are intentionally denormalized onto `document_chunks` so that every vector similarity and full-text query can filter **directly** on `(user_id, is_active)` without joining `document_versions` during HNSW/GIN scans.

```sql
CREATE TYPE chunk_type AS ENUM (
    'prose',
    'table',
    'heading'
);

CREATE TABLE document_chunks (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    document_version_id     UUID NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
    user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    is_active               BOOLEAN NOT NULL DEFAULT FALSE,

    chunk_index             INTEGER NOT NULL CHECK (chunk_index >= 0),
    chunk_type              chunk_type NOT NULL DEFAULT 'prose',
    page_start              INTEGER NOT NULL CHECK (page_start >= 1),
    page_end                INTEGER NOT NULL CHECK (page_end >= page_start),
    section_path            TEXT NULL,
    content                 TEXT NOT NULL,
    token_count             INTEGER NOT NULL CHECK (token_count > 0),
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,

    -- Dense embedding & sparse full-text vector
    embedding               vector(768) NOT NULL,
    search_tsv              TSVECTOR GENERATED ALWAYS AS (
                                to_tsvector('english', COALESCE(section_path, '') || ' ' || content)
                            ) STORED,

    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_document_chunks_ver_idx UNIQUE (document_version_id, chunk_index)
);
```

---

### 3.5 `chat_sessions` & `chat_messages`
Stores multi-turn conversations per user, including structured JSONB citations and refusal metadata.

```sql
CREATE TYPE chat_role AS ENUM ('user', 'assistant');

CREATE TABLE chat_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           TEXT NOT NULL DEFAULT 'New Conversation',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_chat_sessions_user_updated
    ON chat_sessions (user_id, updated_at DESC);

CREATE TABLE chat_messages (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id          UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role                chat_role NOT NULL,
    content             TEXT NOT NULL,
    grounded            BOOLEAN NULL,         -- NULL for user messages; true/false for assistant
    refusal_reason      TEXT NULL,            -- Non-null when assistant refuses due to insufficient evidence
    citations           JSONB NOT NULL DEFAULT '[]'::jsonb,
    scoped_document_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    model_metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_chat_messages_session_created
    ON chat_messages (user_id, session_id, created_at ASC);
```

#### `citations` JSONB Element Shape
```json
[
  {
    "documentId": "uuid",
    "documentVersionId": "uuid",
    "documentTitle": "Q3 Financial Report.pdf",
    "versionNumber": 2,
    "chunkId": "uuid",
    "pageStart": 4,
    "pageEnd": 4,
    "sectionPath": "Revenue Breakdown > Regional Table",
    "verbatimSnippet": "| North America | $4.2M | +14% |",
    "similarityScore": 0.842
  }
]
```

---

## 4. Indexing Strategy & `pgvector` Tuning

### 4.1 Vector Index: Partial HNSW (`WHERE is_active = TRUE`)

```sql
CREATE INDEX idx_document_chunks_embedding_active
    ON document_chunks
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE is_active = TRUE;
```

**Why HNSW over IVFFlat**:
1. **Zero Cold-Start Degradation**: IVFFlat clusters vectors using k-means centroids computed at index creation time. Creating an IVFFlat index on an empty table (during initial DB migration) produces poor or unusable centroids until manually rebuilt. HNSW builds incrementally on every `INSERT` with consistent recall from 10 rows to 1M+ rows.
2. **Partial Predicate (`WHERE is_active = TRUE`)**: Superseded document chunks are completely excluded from the HNSW graph, keeping the vector index compact, reducing memory footprint, and ensuring stale chunks cannot even be traversed during approximate nearest-neighbor (ANN) search.

**Filtered Vector Search Caveat (Multi-Tenant Isolation)**:
In `pgvector`, HNSW traverses the graph globally across all active users and applies `WHERE user_id = $1 AND is_active = TRUE` as a post-filter/visibility check. If a user has a small fraction of total chunks, a naive `LIMIT 24` can under-return results. To guarantee recall:
- At query time inside the retrieval transaction, set:
  - `SET LOCAL hnsw.ef_search = 100;`
  - On `pgvector >= 0.8.0`: `SET LOCAL hnsw.iterative_scan = relaxed_order;` (automatically expands graph traversal until `LIMIT` matching rows for `user_id = $1` are found).
- Also retain a fallback check: if `user_id` has fewer than `200` active chunks total, PostgreSQL's planner can use the composite B-tree index below for an exact cosine scan, which is `< 2ms` and 100% exact.

### 4.2 Composite B-Tree & Full-Text Indexes on `document_chunks`

```sql
-- Composite tenant + active + document scoping index
CREATE INDEX idx_document_chunks_user_active_doc
    ON document_chunks (user_id, is_active, document_id);

-- Version-level lookup (used during atomic version swap)
CREATE INDEX idx_document_chunks_version
    ON document_chunks (document_version_id);

-- Partial GIN index for hybrid keyword / exact-identifier retrieval (e.g., invoice IDs, SKUs)
CREATE INDEX idx_document_chunks_tsv_active
    ON document_chunks
    USING gin (search_tsv)
    WHERE is_active = TRUE;
```

---

## 5. Cascade Delete & Hard Deletion Guarantees

When a user calls `DELETE /api/documents/:id`:

1. **Ownership Check & Path Collection**:
   Within a `BEGIN ... COMMIT` transaction (or `DELETE ... RETURNING`), verify ownership (`WHERE id = $1 AND user_id = $2`) and query all `storage_path` values from `document_versions WHERE document_id = $1 AND user_id = $2`. If no document matches, return `404 Not Found`.
2. **Immediate Database Cascade**:
   Execute:
   ```sql
   DELETE FROM documents
   WHERE id = $1 AND user_id = $2;
   ```
   PostgreSQL immediately cascades:
   - `documents` -> `document_versions` (`ON DELETE CASCADE`)
   - `documents` / `document_versions` -> `document_chunks` (`ON DELETE CASCADE`, removing all text and `vector(768)` embeddings immediately)
   - `documents.active_version_id` constraint (`ON DELETE SET NULL`) avoids any circular FK conflict during cascade.
3. **Scrubbing Historical Chat Citations (Privacy Hygiene)**:
   Any `chat_messages` owned by `user_id` whose `citations` JSONB references the deleted `documentId` have those citation entries scrubbed or marked `documentDeleted: true` with `verbatimSnippet` cleared (`"[Document deleted]"`), ensuring deleted document content does not linger in chat payloads.
4. **Immediate Disk File Removal**:
   After DB commit succeeds, remove every collected `storage_path` file from disk (`fs.rm(filePath, { force: true })`) and prune empty version directories. (If a disk unlink fails transiently, log a structured error for immediate retry without exposing stale DB rows or embeddings.)
