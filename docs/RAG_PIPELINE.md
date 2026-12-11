# RAG Pipeline Architecture

This document details the end-to-end Ingestion, Versioning, Retrieval, and Grounded Citation pipeline for **ViralLens**.

---

## (a) Layout- & Table-Aware Extraction and Chunking Strategy

### 1. Why Naive Extraction Fails
Standard text extractors (e.g., naive `pdf-parse` text concatenation) stream glyphs sequentially without preserving 2D coordinates. Complex tables collapse into interleaved columns on single lines, row-column associations are destroyed, and page numbers are frequently lost.

### 2. Format-Specific Extraction Pipeline (`apps/api/src/services/extraction/`)

All extractors emit a normalized intermediate representation:

```ts
export interface ExtractedBlock {
  type: 'heading' | 'prose' | 'table';
  pageStart: number;
  pageEnd: number;
  sectionPath: string | null; // e.g., "Financial Summary > Q3 Regional Revenue"
  markdown: string;           // Headings as "# ...", tables as GFM "| a | b |"
}

export interface ExtractedDocument {
  pageCount: number;
  blocks: ExtractedBlock[];
}
```

#### A. PDF (`pdfjs-dist` Coordinate Reconstruction)
1. **Per-Page Item Extraction**: Load PDF via `pdfjs-dist` (Node build, worker disabled). For each page `1..N`, extract every `TextItem` with `{ str, x: transform[4], y: transform[5], width, height, fontName }`.
   - If total extracted non-whitespace characters across all pages is `< 20`, reject with `422 EXTRACTION_FAILED` (likely scanned/image-only PDF without embedded text layer).
2. **Line Clustering**: Sort items descending by `y` (top-to-bottom), then ascending by `x` (left-to-right). Group items into visual rows where `|y_i - y_row| <= 0.35 * medianFontHeight`.
3. **Column & Table Detection**:
   - Compute horizontal gaps between consecutive items on each visual row.
   - Identify candidate tabular rows where >= 2 distinct text runs are separated by explicit column gaps (`gap > 2.2 * estimatedSpaceWidth`).
   - Group consecutive candidate rows (minimum 2 rows) whose column X-intervals align within a `±6pt` tolerance into a **table region**.
4. **GFM Table Reconstruction**:
   - Infer column boundaries from clustered X-starts across all rows in the table region.
   - Map each row's text runs into their corresponding column slots (merging wrapped fragments within the same column band; preserving empty cells as `""`).
   - Emit valid GitHub-Flavored Markdown (`| Col 1 | Col 2 |\n| --- | --- |\n| val 1 | val 2 |`) with `type: 'table'` and `pageStart = pageEnd = currentPage`.
5. **Heading & Prose Reconstruction**:
   - Non-table lines with font height `>= 1.18 * bodyMedianHeight` (or bold short lines preceding prose) are classified as `heading` and update the active `sectionPath` stack (`H1 > H2 > H3`).
   - Remaining lines are joined into paragraphs (splitting on vertical gaps `> 1.4 * medianLineSpacing`) as `type: 'prose'`.

#### B. DOCX (`mammoth` HTML -> Deterministic Markdown)
1. Convert `.docx` buffer via `mammoth.convertToHtml` to preserve semantic elements (`<h1>`–`<h6>`, `<p>`, `<ul>/<ol>`, `<table><tr><th><td>`).
2. Walk the HTML DOM deterministically (using `node-html-parser` or `cheerio`):
   - Convert `<h1>`–`<h6>` into Markdown headings and maintain `sectionPath`.
   - Convert `<table>` elements directly into GFM Markdown tables (`type: 'table'`), preserving header rows and cell alignment.
   - Track explicit DOCX page breaks if present; otherwise assign `pageStart = pageEnd = 1` and `pageCount = 1`.

#### C. TXT & Markdown (`.txt`, `.md`)
1. Decode UTF-8 (stripping BOM), normalize `\r\n` to `\n`.
2. Scan line-by-line to detect `#` ATX headings (updating `sectionPath`) and GFM pipe-table blocks (`| ... |` followed by `| --- |`), emitting `heading`, `table`, and `prose` blocks with `pageStart = pageEnd = 1`.

---

### 3. Table-Aware Chunking Strategy

Chunking operates on `ExtractedBlock[]` using deterministic token estimation (`Math.ceil(text.length / 4)` or `tiktoken` / `js-tiktoken` BPE count):

| Parameter | Value | Purpose |
| :--- | :--- | :--- |
| `TARGET_PROSE_TOKENS` | `450` | Ideal dense retrieval granularity |
| `MAX_PROSE_TOKENS` | `600` | Hard ceiling for prose chunks |
| `OVERLAP_TOKENS` | `80` | Sentence-aligned overlap between consecutive prose chunks |
| `MAX_TABLE_TOKENS` | `800` | Max size before row-splitting a large table |

#### Chunking Rules
1. **Never Merge Tables into Random Prose**: Keep `table` blocks isolated as `chunk_type = 'table'` (optionally prepending only the immediate `sectionPath` or 1-line table caption so retrieval captures what the table is about).
2. **Atomic Small Tables**: If a table is `<= 800` tokens, emit the entire Markdown table as a single chunk so every row and column header stays intact.
3. **Header-Preserving Row Split for Oversized Tables**: If a table exceeds `800` tokens:
   - Extract the Markdown header row (`| H1 | H2 | ...`) and separator row (`| --- | --- | ...`).
   - Split data rows into batches such that `header + separator + batchRows <= 800` tokens.
   - Prepend `header + separator` to **every** split chunk (with a subtle prefix `"[Table continued — " + sectionPath + "]"`), ensuring every chunk remains a valid, self-contained Markdown table.
4. **Structure-Aware Prose Splitting**:
   - Never merge prose across different top-level headings if the current buffer exceeds `200` tokens.
   - Split long prose blocks along paragraph (`\n\n`) then sentence boundaries, carrying `80` tokens of trailing overlap into the next chunk within the same section.
   - Record accurate `pageStart` and `pageEnd` (if a prose chunk spans a page boundary, `pageEnd = pageStart + 1`).

---

### 4. Auto-Discovery on Upload

Before a newly uploaded version is marked active, the pipeline generates structured orientation metadata:
1. Build a bounded **Document Digest** (`<= 10,000` tokens):
   - Document title + page count + list of all `sectionPath` headings.
   - First `6` chunks (capturing intro/abstract/executive summary) + up to `4` representative table/later-section chunks sampled evenly across the document.
2. Invoke the LLM with `temperature: 0.1` and strict JSON output validated by Zod:
   ```ts
   const AutoDiscoverySchema = z.object({
     summary: z.string().min(20).max(1200),
     keyTopics: z.array(z.string().min(2).max(80)).min(3).max(8),
     suggestedQuestions: z.tuple([z.string(), z.string(), z.string()]),
   });
   ```
3. Store `summary`, `key_topics`, and `suggested_questions` on `document_versions` so the UI immediately displays an executive overview and 3 clickable starter questions.

---

## (b) Version Superseding Transaction Flow

Versioning guarantees **zero downtime** for existing queries during ingestion and **zero stale reads** once a new version commits.

### Step-by-Step Lifecycle

```text
[1. Upload & Validate] ──> [2. Stage Version Row] ──> [3. Extract/Chunk/Embed/Discover] ──> [4. Atomic Swap TX]
                                (is_active=FALSE)          (No long DB locks held!)           (v_old=FALSE, v_new=TRUE)
```

1. **Upload Validation & Disk Staging**:
   - Validate extension + MIME + magic bytes (`%PDF-` for PDF, `PK\x03\x04` ZIP header for DOCX, valid UTF-8 for TXT/MD) and size `<= 25 MB`.
   - Compute `sha256_hash` and write binary to `<UPLOAD_DIR>/<userId>/<newVersionId>/<uuid>.<ext>`.
2. **Pre-Flight Registration (Short TX)**:
   - Resolve target `documents` row:
     - If `documentId` was provided: verify `WHERE id = $1 AND user_id = $2` (404 if missing).
     - Otherwise: upsert on `(user_id, canonical_name)`.
   - Check if any version for `document_id` currently has `processing_status = 'processing'` (if so, reject with `409 CONFLICT` to prevent concurrent version races).
   - Compute `nextVersionNumber = COALESCE(MAX(version_number), 0) + 1`.
   - Insert `document_versions` with `is_active = FALSE, processing_status = 'processing'`.
3. **Heavy Processing (Outside DB Transaction)**:
   - Run format-specific extraction (`ExtractedDocument`).
   - Run table-aware chunking (`ChunkDraft[]`).
   - Batch-embed all chunks (`batchSize = 64`), asserting `embedding.length === 768` for every vector.
   - Run Auto-Discovery (`summary`, `keyTopics`, `suggestedQuestions`).
   - *Failure Safety*: If any step in Phase 3 throws:
     - Update the staged `document_versions` row to `processing_status = 'failed', error_message = ...` (keeping `is_active = FALSE`).
     - Delete the staged binary file from disk.
     - **Result**: Any prior active version (`v1`) remains `is_active = TRUE` and completely unaffected!
4. **Atomic Activation & Superseding Transaction (`BEGIN ... COMMIT`)**:
   ```sql
   BEGIN;

   -- 1. Serialize concurrent swaps on the logical document
   SELECT id FROM documents
   WHERE id = $documentId AND user_id = $userId
   FOR UPDATE;

   -- 2. Supersede previous active version(s)
   UPDATE document_versions
   SET is_active = FALSE,
       superseded_at = NOW()
   WHERE document_id = $documentId
     AND user_id = $userId
     AND is_active = TRUE;

   -- 3. Deactivate all chunks of previous active version(s)
   UPDATE document_chunks
   SET is_active = FALSE
   WHERE document_id = $documentId
     AND user_id = $userId
     AND is_active = TRUE;

   -- 4. Bulk insert new chunks with is_active = TRUE
   INSERT INTO document_chunks (...) VALUES (...);

   -- 5. Activate the new version with auto-discovery metadata
   UPDATE document_versions
   SET is_active = TRUE,
       processing_status = 'ready',
       page_count = $pageCount,
       summary = $summary,
       key_topics = $keyTopics::jsonb,
       suggested_questions = $suggestedQuestions::jsonb
   WHERE id = $newVersionId
     AND user_id = $userId;

   -- 6. Point parent document to active version
   UPDATE documents
   SET active_version_id = $newVersionId,
       title = COALESCE($title, title),
       updated_at = NOW()
   WHERE id = $documentId
     AND user_id = $userId;

   COMMIT;
   ```
   Because `ux_document_versions_one_active` enforces `UNIQUE (document_id) WHERE is_active = TRUE`, PostgreSQL guarantees at the storage level that old versions are deactivated before the new version becomes active.

---

## (c) Retrieval, Thresholding, Reranking & Grounded Citation Design

### 1. Tenant- & Active-Version-Scoped Hybrid Retrieval

1. **Scope Validation**:
   - If `documentIds` is provided in `POST /api/chat`, verify every ID exists in `documents WHERE id = ANY($1) AND user_id = $userId`. If any ID is missing/unowned, return `404 Not Found`.
2. **Query Embedding**:
   - Embed the user's question with the exact same embedding model & dimension (`768`) used during ingestion.
3. **Hybrid Candidate Retrieval (Inside a Read Transaction)**:
   - Set `SET LOCAL hnsw.ef_search = 100;` (and `SET LOCAL hnsw.iterative_scan = relaxed_order;` when supported by `pgvector >= 0.8.0`).
   - Run **two parallel/CTE queries**, both strictly filtered by `c.user_id = $userId AND c.is_active = TRUE` (plus `AND c.document_id = ANY($docIds)` when scoped):
     - **Dense Vector Top-24**: Order by `c.embedding <=> $queryVec::vector ASC`, computing `cosineSimilarity = 1 - (c.embedding <=> $queryVec::vector)`.
     - **Sparse Lexical Top-24**: Match `c.search_tsv @@ websearch_to_tsquery('english', $query)` ordered by `ts_rank_cd(c.search_tsv, websearch_to_tsquery('english', $query)) DESC` (catches exact table codes, IDs, dates, and acronyms).
   - Join `documents d` and `document_versions dv` to attach `documentTitle` and `versionNumber` (also asserting `dv.is_active = TRUE`).

### 2. Fusion, Thresholding & Context Selection

1. **Reciprocal Rank Fusion (RRF)**:
   For each candidate chunk `c` in the union of dense + lexical results:
   $$\text{RRF}(c) = \frac{0.7}{60 + \text{rank}_{\text{dense}}(c)} + \frac{0.3}{60 + \text{rank}_{\text{lexical}}(c)}$$
   *(If absent from one list, that term is `0`.)*
2. **Relevance Threshold Gate**:
   - Keep a chunk only if:
     - `cosineSimilarity >= 0.30` (`MIN_COSINE_SIMILARITY`), **OR**
     - It ranked in Top-5 lexical matches **AND** `cosineSimilarity >= 0.22` (protects exact-keyword lookups in dense tables).
   - **Pre-Generation Refusal Short-Circuit**: If `survivingChunks.length === 0`, do **not** call the answer LLM. Immediately persist and return:
     - `grounded: false`
     - `refusalReason: "NO_RELEVANT_ACTIVE_CHUNKS"`
     - `citations: []`
     - `content: "I could not find relevant information in your active documents to answer that question."`
3. **Context Packing & Score-Gap Filter**:
   - Sort surviving chunks by `RRF` descending.
   - Optionally drop trailing tail chunks whose `cosineSimilarity < topScore - 0.25` to eliminate noisy context dilution.
   - Pack up to `MAX_CONTEXT_CHUNKS = 8` chunks while respecting `MAX_CONTEXT_TOKENS = 4500`.

### 3. Grounded Citation Prompt Design

Each selected chunk is formatted into a numbered source block with explicit metadata:

```text
[SOURCE 1]
chunkId: 7f3c9b12-...
documentTitle: Q3_Financial_Report.pdf (v2)
pages: 4
section: Regional Revenue > Breakdown Table
content:
| Region | Q3 Revenue | YoY |
| --- | --- | --- |
| North America | $4.2M | +14% |
```

#### System Prompt Rules
- **Closed-World Mandate**: Answer **only** using facts explicitly stated in the provided `[SOURCE N]` blocks. Do not use outside knowledge, do not extrapolate missing numbers, and do not guess.
- **Explicit Refusal Mandate**: If the sources do not contain enough evidence to answer the question (or only partially address it without answering the core question), set `"grounded": false`, explain clearly what is missing in `"answer"`, and return `"citations": []` (or cite only the supported partial facts while explicitly stating what is missing).
- **Mandatory Structured JSON Output** (enforced via structured outputs / JSON mode + Zod validation):
  ```ts
  const LlmGroundedAnswerSchema = z.object({
    grounded: z.boolean(),
    refusalReason: z.string().nullable(),
    answer: z.string().min(1),
    citations: z.array(
      z.object({
        chunkId: z.string().uuid(),
        pageNumber: z.number().int().min(1),
        verbatimSnippet: z.string().min(1).max(500),
      })
    ),
  });
  ```
- **Verbatim Quote Requirement**: Every `verbatimSnippet` must be copied word-for-word (or exact Markdown table row) from the cited `[SOURCE N]`'s `content`.

### 4. Post-Generation Citation Verification Layer

Before persisting or returning the assistant's response, TypeScript verifies every LLM claim:

1. **Source Membership Check**: Every `citation.chunkId` returned by the LLM **must** exist in the `retrievedChunkMap` for this exact request (which already guarantees `user_id = $userId` and `is_active = TRUE`). Any unknown `chunkId` is dropped immediately.
2. **Page Bounds Check**: Clamp/verify `pageNumber` lies within `[chunk.pageStart, chunk.pageEnd]` (defaulting to `chunk.pageStart` if out of bounds).
3. **Verbatim Substring Verification**:
   - Normalize whitespace (`str.replace(/\s+/g, ' ').trim().toLowerCase()`) on both `verbatimSnippet` and `chunk.content`.
   - Confirm `normalizedContent.includes(normalizedSnippet)`.
   - If the LLM slightly paraphrased a snippet: drop the unverified snippet (or extract the closest matching verbatim sentence/table row if lexical overlap >= 85%, otherwise discard that citation).
4. **Groundedness Safety Fallback**:
   - If `llmOutput.grounded === true` yet `verifiedCitations.length === 0`, treat the response as ungrounded (`grounded: false`, `refusalReason: "UNVERIFIED_CITATIONS"`) and replace the answer with a safe refusal stating that verifiable supporting excerpts could not be confirmed in the active documents.
