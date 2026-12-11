-- 001_initial_schema.sql
-- ViralLens initial PostgreSQL + pgvector (768-dim) schema

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           TEXT NOT NULL,
    password_hash   TEXT NOT NULL,
    full_name       TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email_lower
    ON users (LOWER(email));

-- 2. Documents (logical document group owned by a user)
CREATE TABLE IF NOT EXISTS documents (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title               TEXT NOT NULL,
    canonical_name      TEXT NOT NULL,
    active_version_id   UUID NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_documents_user_canonical_name
    ON documents (user_id, canonical_name);

CREATE INDEX IF NOT EXISTS idx_documents_user_updated
    ON documents (user_id, updated_at DESC);

-- 3. Document Versions
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'document_processing_status') THEN
        CREATE TYPE document_processing_status AS ENUM ('processing', 'ready', 'failed');
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS document_versions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    version_number          INTEGER NOT NULL CHECK (version_number >= 1),
    is_active               BOOLEAN NOT NULL DEFAULT FALSE,
    processing_status       document_processing_status NOT NULL DEFAULT 'processing',
    error_message           TEXT NULL,

    original_filename       TEXT NOT NULL,
    mime_type               TEXT NOT NULL,
    file_size_bytes         BIGINT NOT NULL CHECK (file_size_bytes > 0),
    sha256_hash             TEXT NOT NULL,
    storage_path            TEXT NOT NULL,
    page_count              INTEGER NOT NULL DEFAULT 1 CHECK (page_count >= 1),

    summary                 TEXT NULL,
    key_topics              JSONB NOT NULL DEFAULT '[]'::jsonb,
    suggested_questions     JSONB NOT NULL DEFAULT '[]'::jsonb,

    superseded_at           TIMESTAMPTZ NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_document_versions_doc_ver UNIQUE (document_id, version_number)
);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_documents_active_version') THEN
        ALTER TABLE documents
            ADD CONSTRAINT fk_documents_active_version
            FOREIGN KEY (active_version_id)
            REFERENCES document_versions(id)
            ON DELETE SET NULL;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_document_versions_one_active
    ON document_versions (document_id)
    WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_document_versions_user_active
    ON document_versions (user_id, is_active, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_document_versions_document_ver
    ON document_versions (document_id, version_number DESC);

-- 4. Document Chunks (768-dim vector for Gemini gemini-embedding-001)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'chunk_type') THEN
        CREATE TYPE chunk_type AS ENUM ('prose', 'table', 'heading');
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS document_chunks (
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

    embedding               vector(768) NOT NULL,
    search_tsv              TSVECTOR GENERATED ALWAYS AS (
                                to_tsvector('english', COALESCE(section_path, '') || ' ' || content)
                            ) STORED,

    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_document_chunks_ver_idx UNIQUE (document_version_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_document_chunks_embedding_active
    ON document_chunks
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64)
    WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_document_chunks_user_active_doc
    ON document_chunks (user_id, is_active, document_id);

CREATE INDEX IF NOT EXISTS idx_document_chunks_version
    ON document_chunks (document_version_id);

CREATE INDEX IF NOT EXISTS idx_document_chunks_tsv_active
    ON document_chunks
    USING gin (search_tsv)
    WHERE is_active = TRUE;

-- 5. Chat Sessions & Messages
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'chat_role') THEN
        CREATE TYPE chat_role AS ENUM ('user', 'assistant');
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS chat_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title           TEXT NOT NULL DEFAULT 'New Conversation',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_updated
    ON chat_sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id          UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role                chat_role NOT NULL,
    content             TEXT NOT NULL,
    grounded            BOOLEAN NULL,
    refusal_reason      TEXT NULL,
    citations           JSONB NOT NULL DEFAULT '[]'::jsonb,
    scoped_document_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    model_metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session_created
    ON chat_messages (user_id, session_id, created_at ASC);
