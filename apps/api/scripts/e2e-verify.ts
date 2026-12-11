import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AuthResponse,
  ChatResponse,
  DeleteDocumentResponse,
  GetDocumentResponse,
  ListDocumentsResponse,
  UploadDocumentResponse,
} from '@virallens/shared';
import { Pool } from 'pg';
import '../src/config/env';
import { env } from '../src/config/env';

const API_URL = (process.env['E2E_API_URL'] ?? `http://localhost:${env.PORT}`).replace(/\/+$/, '');
const REFUSAL_TEXT = "I couldn't find an answer to that in your active documents.";
const TS = Date.now();
const USER_A_EMAIL = `e2e_a_${TS}@example.com`;
const USER_B_EMAIL = `e2e_b_${TS}@example.com`;
const PASSWORD = 'StrongPassword123!';

function extractCookie(headerValue: string | null): string {
  if (!headerValue) return '';
  return headerValue.split(';')[0] ?? '';
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function assertApiHealthy(): Promise<void> {
  const deadline = Date.now() + 8_000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API_URL}/health`);
      if (res.ok) {
        const json = (await res.json()) as { status?: string; db?: string };
        assert.equal(json.status, 'ok', 'API health status must be ok');
        assert.equal(json.db, 'connected', 'API database health must be connected');
        return;
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  const msg = lastError instanceof Error ? lastError.message : 'unreachable';
  throw new Error(
    `API is not reachable at ${API_URL} (${msg}). Start the API server before running npm run verify:e2e.`
  );
}

async function signup(email: string, fullName: string): Promise<{ userId: string; cookie: string }> {
  const res = await fetch(`${API_URL}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD, fullName }),
  });
  assert.equal(res.status, 201, `Signup failed for ${email} with status ${res.status}`);
  const cookie = extractCookie(res.headers.get('set-cookie'));
  assert.ok(cookie.length > 0, 'Expected HttpOnly session cookie on signup');
  const body = (await res.json()) as AuthResponse;
  return { userId: body.user.id, cookie };
}

async function main(): Promise<void> {
  await assertApiHealthy();
  console.log(`[e2e] Connected to healthy API at ${API_URL}`);

  const pool = new Pool({ connectionString: env.DATABASE_URL });
  let userAId = '';
  let userBId = '';
  const seenUploadDirs = new Set<string>();

  try {
    const userA = await signup(USER_A_EMAIL, 'E2E User A');
    userAId = userA.userId;
    const userB = await signup(USER_B_EMAIL, 'E2E User B');
    userBId = userB.userId;

    // ------------------------------------------------------------------
    // Requirement 4 (Auto-Discovery) & Requirement 2 (Complex Table v1)
    // ------------------------------------------------------------------
    const v1Markdown = [
      '# Acme Global Operations Q1 Metrics',
      '',
      'Acme Global Operations tracks regional enterprise ARR and expansion quarterly.',
      '',
      '## Regional Performance Table',
      '',
      '| Region | Q1 Revenue | YoY Growth | Net Retention |',
      '| --- | --- | --- | --- |',
      '| North America | $4,250,000 | +14.2% | 118% |',
      '| EMEA | $2,180,000 | +9.5% | 112% |',
      '| APAC | $1,390,000 | +22.8% | 121% |',
    ].join('\n');

    const formV1 = new FormData();
    formV1.append(
      'file',
      new Blob([v1Markdown], { type: 'text/markdown' }),
      'acme_q1_metrics.md'
    );

    const uploadV1Res = await fetch(`${API_URL}/api/documents/upload`, {
      method: 'POST',
      headers: { Cookie: userA.cookie },
      body: formV1,
    });
    const uploadV1Raw = await uploadV1Res.text();
    assert.equal(uploadV1Res.status, 201, `Upload v1 failed: ${uploadV1Raw}`);
    const uploadV1 = JSON.parse(uploadV1Raw) as UploadDocumentResponse;
    const docId = uploadV1.document.id;

    // Auto-Discovery assertions
    assert.equal(uploadV1.document.activeVersion.versionNumber, 1);
    assert.equal(uploadV1.document.activeVersion.isActive, true);
    assert.equal(
      uploadV1.document.activeVersion.summaryBullets?.length,
      3,
      'Expected 3 executive summary bullets'
    );
    assert.ok(
      uploadV1.document.activeVersion.keyTopics.length >= 3,
      'Expected at least 3 key topics'
    );
    assert.equal(
      uploadV1.document.activeVersion.suggestedQuestions.length,
      3,
      'Expected 3 suggested starter questions'
    );
    console.log('[e2e] PASS: Auto-discovery populated 3 bullets, key topics, and 3 questions');

    // ------------------------------------------------------------------
    // Requirement 1: Strict Tenant Isolation
    // ------------------------------------------------------------------
    const bListRes = await fetch(`${API_URL}/api/documents`, {
      headers: { Cookie: userB.cookie },
    });
    assert.equal(bListRes.status, 200);
    const bList = (await bListRes.json()) as ListDocumentsResponse;
    assert.equal(bList.documents.length, 0, 'User B document list must be empty');
    assert.equal(bList.total, 0);

    const bGetRes = await fetch(`${API_URL}/api/documents/${docId}`, {
      headers: { Cookie: userB.cookie },
    });
    assert.equal(bGetRes.status, 404, 'User B GET on User A document must return 404');

    const bDelRes = await fetch(`${API_URL}/api/documents/${docId}`, {
      method: 'DELETE',
      headers: { Cookie: userB.cookie },
    });
    assert.equal(bDelRes.status, 404, 'User B DELETE on User A document must return 404');

    const bChatRes = await fetch(`${API_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userB.cookie },
      body: JSON.stringify({ message: 'What was APAC Q1 Revenue and YoY Growth?' }),
    });
    assert.equal(bChatRes.status, 200);
    const bChat = (await bChatRes.json()) as ChatResponse;
    assert.equal(bChat.answered, false);
    assert.equal(bChat.answerMarkdown, REFUSAL_TEXT);
    assert.equal(bChat.citations.length, 0);
    console.log('[e2e] PASS: Tenant isolation verified across list, get, delete, and chat');

    // ------------------------------------------------------------------
    // Requirement 2: Complex Table Accuracy (v1)
    // ------------------------------------------------------------------
    const tableChatV1Res = await fetch(`${API_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ message: 'What was APAC Q1 Revenue and YoY Growth?' }),
    });
    assert.equal(tableChatV1Res.status, 200);
    const tableChatV1 = (await tableChatV1Res.json()) as ChatResponse;
    assert.equal(tableChatV1.answered, true);
    assert.ok(
      tableChatV1.answerMarkdown.includes('1,390,000') || tableChatV1.answerMarkdown.includes('1.39'),
      `Expected v1 APAC revenue in answer: ${tableChatV1.answerMarkdown}`
    );
    assert.ok(
      tableChatV1.answerMarkdown.includes('22.8'),
      `Expected v1 APAC YoY growth in answer: ${tableChatV1.answerMarkdown}`
    );
    assert.ok(tableChatV1.citations.length >= 1, 'Expected valid citation for table answer');
    assert.ok(
      (tableChatV1.citations[0]?.pageStart ?? 0) >= 1,
      'Citation must include valid pageStart'
    );
    console.log('[e2e] PASS: Complex table accuracy verified on v1');

    // ------------------------------------------------------------------
    // Requirement 3: Version Superseding (v2 replaces v1)
    // ------------------------------------------------------------------
    const v2Markdown = [
      '# Acme Global Operations Q1 Metrics (Audited Final)',
      '',
      'Audited final numbers revise APAC Q1 performance upward.',
      '',
      '## Regional Performance Table',
      '',
      '| Region | Q1 Revenue | YoY Growth | Net Retention |',
      '| --- | --- | --- | --- |',
      '| North America | $4,250,000 | +14.2% | 118% |',
      '| EMEA | $2,180,000 | +9.5% | 112% |',
      '| APAC | $1,950,000 | +31.4% | 126% |',
    ].join('\n');

    const formV2 = new FormData();
    formV2.append(
      'file',
      new Blob([v2Markdown], { type: 'text/markdown' }),
      'acme_q1_metrics.md'
    );

    const uploadV2Res = await fetch(`${API_URL}/api/documents/upload`, {
      method: 'POST',
      headers: { Cookie: userA.cookie },
      body: formV2,
    });
    const uploadV2Raw = await uploadV2Res.text();
    assert.equal(uploadV2Res.status, 201, `Upload v2 failed: ${uploadV2Raw}`);
    const uploadV2 = JSON.parse(uploadV2Raw) as UploadDocumentResponse;
    assert.equal(uploadV2.document.id, docId);
    assert.equal(uploadV2.supersededVersionNumber, 1);

    const detailRes = await fetch(`${API_URL}/api/documents/${docId}`, {
      headers: { Cookie: userA.cookie },
    });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as GetDocumentResponse;
    const apiV1 = detail.document.versions.find((v) => v.versionNumber === 1);
    const apiV2 = detail.document.versions.find((v) => v.versionNumber === 2);
    assert.equal(apiV1?.isActive, false);
    assert.equal(apiV2?.isActive, true);

    // SQL check on document_versions & document_chunks
    const sqlVer = await pool.query<{ version_number: number; is_active: boolean }>(
      `SELECT version_number, is_active
       FROM document_versions
       WHERE document_id = $1 AND user_id = $2
       ORDER BY version_number ASC`,
      [docId, userAId]
    );
    assert.equal(sqlVer.rows[0]?.is_active, false, 'v1 must have is_active=false in DB');
    assert.equal(sqlVer.rows[1]?.is_active, true, 'v2 must have is_active=true in DB');

    const tableChatV2Res = await fetch(`${API_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ message: 'What was APAC Q1 Revenue and YoY Growth?' }),
    });
    assert.equal(tableChatV2Res.status, 200);
    const tableChatV2 = (await tableChatV2Res.json()) as ChatResponse;
    assert.equal(tableChatV2.answered, true);
    assert.ok(
      tableChatV2.answerMarkdown.includes('1,950,000') || tableChatV2.answerMarkdown.includes('1.95'),
      `Expected v2 APAC revenue in answer: ${tableChatV2.answerMarkdown}`
    );
    assert.ok(
      tableChatV2.answerMarkdown.includes('31.4'),
      `Expected v2 APAC growth in answer: ${tableChatV2.answerMarkdown}`
    );
    assert.ok(
      !tableChatV2.answerMarkdown.includes('1,390,000') && !tableChatV2.answerMarkdown.includes('22.8'),
      `Answer leaked superseded v1 figures: ${tableChatV2.answerMarkdown}`
    );
    assert.ok(tableChatV2.citations.every((c) => c.versionNumber === 2));
    console.log('[e2e] PASS: Version superseding verified with zero v1 leakage');

    // ------------------------------------------------------------------
    // Requirement 5: Grounded Refusal
    // ------------------------------------------------------------------
    const refusalRes = await fetch(`${API_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ message: "What is the CEO's favorite coffee brand and roast?" }),
    });
    assert.equal(refusalRes.status, 200);
    const refusal = (await refusalRes.json()) as ChatResponse;
    assert.equal(refusal.answered, false);
    assert.equal(refusal.answerMarkdown, REFUSAL_TEXT);
    assert.equal(refusal.citations.length, 0);
    console.log('[e2e] PASS: Grounded refusal verified');

    // ------------------------------------------------------------------
    // Requirement 6: Hard Deletion
    // ------------------------------------------------------------------
    const pathsRes = await pool.query<{ storage_path: string }>(
      `SELECT storage_path FROM document_versions WHERE document_id = $1 AND user_id = $2`,
      [docId, userAId]
    );
    const storedPaths = pathsRes.rows.map((r) => r.storage_path);
    assert.equal(storedPaths.length, 2);
    for (const p of storedPaths) {
      seenUploadDirs.add(path.dirname(p));
      assert.equal(await fileExists(p), true, `Expected uploaded file on disk: ${p}`);
    }

    const delRes = await fetch(`${API_URL}/api/documents/${docId}`, {
      method: 'DELETE',
      headers: { Cookie: userA.cookie },
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as DeleteDocumentResponse;
    assert.equal(delJson.deletedDocumentId, docId);
    assert.equal(delJson.versionsDeleted, 2);
    assert.equal(delJson.filesRemoved, 2);

    const docCnt = (
      await pool.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM documents WHERE id = $1', [docId])
    ).rows[0]?.c;
    const verCnt = (
      await pool.query<{ c: number }>(
        'SELECT COUNT(*)::int AS c FROM document_versions WHERE document_id = $1',
        [docId]
      )
    ).rows[0]?.c;
    const chunkCnt = (
      await pool.query<{ c: number }>(
        'SELECT COUNT(*)::int AS c FROM document_chunks WHERE document_id = $1',
        [docId]
      )
    ).rows[0]?.c;
    assert.equal(docCnt, 0);
    assert.equal(verCnt, 0);
    assert.equal(chunkCnt, 0);

    for (const p of storedPaths) {
      assert.equal(await fileExists(p), false, `Deleted file still present on disk: ${p}`);
    }

    const postDeleteChatRes = await fetch(`${API_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ message: 'What was APAC Q1 Revenue?' }),
    });
    assert.equal(postDeleteChatRes.status, 200);
    const postDeleteChat = (await postDeleteChatRes.json()) as ChatResponse;
    assert.equal(postDeleteChat.answered, false);
    assert.equal(postDeleteChat.answerMarkdown, REFUSAL_TEXT);
    assert.equal(postDeleteChat.citations.length, 0);
    console.log('[e2e] PASS: Hard deletion removed DB rows, embeddings, files, and RAG matches');

    console.log('[e2e] ALL 6 CORE REQUIREMENTS VERIFIED SUCCESSFULLY');
  } finally {
    const userIds = [userAId, userBId].filter(Boolean);
    if (userIds.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
      for (const dir of seenUploadDirs) {
        await fs.rm(dir, { recursive: true, force: true });
      }
      for (const uid of userIds) {
        await fs.rm(path.resolve(process.cwd(), env.STORAGE_DIR, uid), {
          recursive: true,
          force: true,
        });
        await fs.rm(path.resolve(process.cwd(), '../..', env.STORAGE_DIR, uid), {
          recursive: true,
          force: true,
        });
      }
      console.log('[e2e] Cleanup complete');
    }
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[e2e] Verification failed:', err);
  process.exit(1);
});
