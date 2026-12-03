import type { Env } from "./env";
import { json } from "./http";
import { verifyTurnstile } from "./turnstile";

export const MAX_UPLOAD_BODY_BYTES = 262_144; // 256 KiB
export const MAX_CHUNKS_PER_BATCH = 20;
export const MAX_CHUNKS_PER_DOC = 400;
export const MAX_DOCS_PER_SESSION_DAY = 3;
export const MAX_TOTAL_UPLOADED_CHUNKS = 3500;
export const MAX_PAGES = 300;
const MAX_CHUNK_CHARS = 8000;
const VECTOR_META_MAX_CHARS = 7000;
const EMBED_MODEL = "@cf/qwen/qwen3-embedding-0.6b";
const DOC_ID_RE = /^[a-f0-9]{16,64}$/;

export function sessionNamespace(sessionId: string): string {
  return `sess:${sessionId}`;
}

export function scopedDocId(sessionId: string, rawDocId: string): string {
  return `${sessionId.slice(0, 12)}-${rawDocId}`;
}

type UploadChunk = {
  ordinal: number;
  pageStart: number;
  pageEnd: number;
  text: string;
};

type UploadPayload = {
  docId: string;
  title: string;
  pages: number;
  chunks: UploadChunk[];
};

async function readCappedBytes(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function parseUploadBody(raw: unknown): UploadPayload | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const { docId, title, pages, chunks } = obj;
  if (typeof docId !== "string" || !DOC_ID_RE.test(docId)) return null;
  if (typeof title !== "string") return null;
  const cleanTitle = title.trim();
  if (cleanTitle.length === 0 || cleanTitle.length > 200) return null;
  if (typeof pages !== "number" || !Number.isInteger(pages) || pages < 1 || pages > MAX_PAGES) return null;
  if (!Array.isArray(chunks) || chunks.length === 0 || chunks.length > MAX_CHUNKS_PER_BATCH) return null;

  const validated: UploadChunk[] = [];
  for (const item of chunks) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const c = item as Record<string, unknown>;
    if (
      typeof c.ordinal !== "number" ||
      !Number.isInteger(c.ordinal) ||
      c.ordinal < 0 ||
      c.ordinal >= MAX_CHUNKS_PER_DOC
    ) {
      return null;
    }
    if (
      typeof c.pageStart !== "number" ||
      !Number.isInteger(c.pageStart) ||
      c.pageStart < 1 ||
      c.pageStart > pages
    ) {
      return null;
    }
    if (
      typeof c.pageEnd !== "number" ||
      !Number.isInteger(c.pageEnd) ||
      c.pageEnd < c.pageStart ||
      c.pageEnd > pages
    ) {
      return null;
    }
    if (typeof c.text !== "string") return null;
    const text = c.text.normalize("NFC").trim();
    if (text.length === 0 || text.length > MAX_CHUNK_CHARS) return null;
    validated.push({ ordinal: c.ordinal, pageStart: c.pageStart, pageEnd: c.pageEnd, text });
  }
  return { docId, title: cleanTitle, pages, chunks: validated };
}

function safeExcerptText(text: string, maxChars: number): string {
  let s = text.slice(0, maxChars);
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
  return s;
}

export async function handleListDocs(env: Env, sessionId: string | null): Promise<Response> {
  const nowIso = new Date().toISOString();
  const ns = sessionId ? sessionNamespace(sessionId) : "";
  const sql = sessionId
    ? "SELECT d.id, d.namespace, d.title, d.source, d.license, d.pages, d.created_at, e.expires_at " +
      "FROM documents d LEFT JOIN document_expiry e ON e.doc_id = d.id " +
      "WHERE d.namespace = 'public' OR (d.namespace = ?1 AND (e.expires_at IS NULL OR e.expires_at > ?2)) " +
      "ORDER BY d.namespace = 'public' DESC, d.created_at DESC"
    : "SELECT d.id, d.namespace, d.title, d.source, d.license, d.pages, d.created_at, NULL AS expires_at " +
      "FROM documents d WHERE d.namespace = 'public' ORDER BY d.created_at DESC";

  const stmt = sessionId ? env.DB.prepare(sql).bind(ns, nowIso) : env.DB.prepare(sql);
  const { results } = await stmt.all<{
    id: string;
    namespace: string;
    title: string;
    source: string;
    license: string;
    pages: number;
    created_at: string;
    expires_at: string | null;
  }>();

  return json({
    docs: results.map((r) => ({
      id: r.id,
      scope: r.namespace === "public" ? "public" : "session",
      title: r.title,
      source: r.source,
      license: r.license,
      pages: r.pages,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    })),
  });
}

export async function handleUploadDocs(req: Request, env: Env, sessionId: string): Promise<Response> {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_UPLOAD_BODY_BYTES)) {
    return json({ error: "payload_too_large" }, 413);
  }
  const bytes = await readCappedBytes(req, MAX_UPLOAD_BODY_BYTES);
  if (bytes === null) return json({ error: "payload_too_large" }, 413);

  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return json({ error: "invalid_upload" }, 400);
  }
  const payload = parseUploadBody(raw);
  if (!payload) return json({ error: "invalid_upload" }, 400);

  if (env.TURNSTILE_SECRET_KEY?.trim()) {
    const tsToken = typeof (raw as { turnstileToken?: unknown }).turnstileToken === "string"
      ? (raw as { turnstileToken: string }).turnstileToken
      : undefined;
    const ts = await verifyTurnstile(req, tsToken, env);
    if (!ts.ok) return json({ error: ts.code }, 403);
  }

  const ns = sessionNamespace(sessionId);
  const docId = scopedDocId(sessionId, payload.docId);
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 86_400_000).toISOString();

  // Enforce per-session document cap (3), per-doc chunk cap (400), and global uploaded chunk cap (3500).
  const [docCountRes, docChunksRes, globalChunksRes] = await env.DB.batch<{ cnt: number }>([
    env.DB.prepare(
      "SELECT count(*) AS cnt FROM documents d LEFT JOIN document_expiry e ON e.doc_id = d.id " +
        "WHERE d.namespace = ?1 AND d.id != ?2 AND (e.expires_at IS NULL OR e.expires_at > ?3)",
    ).bind(ns, docId, createdAt),
    env.DB.prepare("SELECT count(*) AS cnt FROM chunks WHERE doc_id = ?1 AND namespace = ?2").bind(docId, ns),
    env.DB.prepare("SELECT count(*) AS cnt FROM chunks WHERE namespace LIKE 'sess:%'"),
  ]);

  const otherDocs = docCountRes.results[0]?.cnt ?? 0;
  if (otherDocs >= MAX_DOCS_PER_SESSION_DAY) {
    return json({ error: "session_doc_limit" }, 429);
  }
  const existingDocChunks = docChunksRes.results[0]?.cnt ?? 0;
  if (existingDocChunks + payload.chunks.length > MAX_CHUNKS_PER_DOC) {
    return json({ error: "doc_chunk_limit" }, 400);
  }
  const totalUploaded = globalChunksRes.results[0]?.cnt ?? 0;
  if (totalUploaded + payload.chunks.length > MAX_TOTAL_UPLOADED_CHUNKS) {
    return json({ error: "upload_capacity_full" }, 429);
  }

  // Embed batch in one Workers AI call.
  const embedOut = (await (env.AI as unknown as { run(m: string, i: unknown): Promise<unknown> }).run(EMBED_MODEL, {
    text: payload.chunks.map((c) => c.text),
  })) as { data?: number[][] };
  const vectorsData = embedOut.data;
  if (!Array.isArray(vectorsData) || vectorsData.length !== payload.chunks.length) {
    return json({ error: "embed_failed" }, 502);
  }

  const chunkRows = payload.chunks.map((c, idx) => ({
    id: `${docId}:${String(c.ordinal).padStart(5, "0")}`,
    ordinal: c.ordinal,
    pageStart: c.pageStart,
    pageEnd: c.pageEnd,
    text: c.text,
    values: vectorsData[idx],
  }));

  await env.VEC.upsert(
    chunkRows.map((c) => ({
      id: c.id,
      values: c.values,
      namespace: ns,
      metadata: {
        doc_id: docId,
        page_start: c.pageStart,
        page_end: c.pageEnd,
        text: safeExcerptText(c.text, VECTOR_META_MAX_CHARS),
        open_license: false, // User uploads NEVER go to Google Gemini free tier.
      },
    })),
  );

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      "INSERT OR IGNORE INTO documents(id, namespace, title, source, license, pages, created_at) " +
        "VALUES (?1, ?2, ?3, 'user-upload', 'private-session', ?4, ?5)",
    ).bind(docId, ns, payload.title, payload.pages, createdAt),
    env.DB.prepare(
      "INSERT INTO document_expiry(doc_id, namespace, expires_at) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT(doc_id) DO UPDATE SET expires_at = excluded.expires_at",
    ).bind(docId, ns, expiresAt),
  ];

  for (const c of chunkRows) {
    stmts.push(
      env.DB.prepare(
        "INSERT OR REPLACE INTO chunks(id, doc_id, namespace, ordinal, page_start, page_end, text) " +
          "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      ).bind(c.id, docId, ns, c.ordinal, c.pageStart, c.pageEnd, c.text),
      env.DB.prepare("DELETE FROM chunks_fts WHERE chunk_id = ?1").bind(c.id),
      env.DB.prepare("INSERT INTO chunks_fts(chunk_id, namespace, text) VALUES (?1, ?2, ?3)").bind(c.id, ns, c.text),
    );
  }
  await env.DB.batch(stmts);

  return json({ docId, uploaded: chunkRows.length, expiresAt });
}

export async function handleDeleteDoc(env: Env, sessionId: string, docId: string): Promise<Response> {
  const ns = sessionNamespace(sessionId);
  const doc = await env.DB.prepare("SELECT id FROM documents WHERE id = ?1 AND namespace = ?2")
    .bind(docId, ns)
    .first<{ id: string }>();
  if (!doc) return json({ error: "not_found" }, 404);

  const { results } = await env.DB.prepare("SELECT id FROM chunks WHERE doc_id = ?1 AND namespace = ?2")
    .bind(docId, ns)
    .all<{ id: string }>();
  const chunkIds = results.map((r) => r.id);

  for (let i = 0; i < chunkIds.length; i += 100) {
    await env.VEC.deleteByIds(chunkIds.slice(i, i + 100));
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?1 AND namespace = ?2)").bind(docId, ns),
    env.DB.prepare("DELETE FROM chunks WHERE doc_id = ?1 AND namespace = ?2").bind(docId, ns),
    env.DB.prepare("DELETE FROM document_expiry WHERE doc_id = ?1 AND namespace = ?2").bind(docId, ns),
    env.DB.prepare("DELETE FROM documents WHERE id = ?1 AND namespace = ?2").bind(docId, ns),
  ]);

  return json({ deleted: true, docId, chunksDeleted: chunkIds.length });
}
