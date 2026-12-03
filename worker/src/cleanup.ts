import type { Env } from "./env";

export type CleanupReport = {
  expiredDocs: number;
  deletedVectors: number;
  prunedUsage: number;
  prunedSessions: number;
};

const DOC_BATCH_LIMIT = 20;
const VECTOR_DELETE_BATCH = 50;
const USAGE_KEEP_DAYS = 2;
const SESSION_KEEP_MS = 86_400_000;

export async function runCleanup(env: Env, now = new Date()): Promise<CleanupReport> {
  const nowIso = now.toISOString();
  const { results: expired } = await env.DB.prepare(
    "SELECT doc_id AS id, namespace FROM document_expiry WHERE expires_at <= ?1 LIMIT ?2",
  )
    .bind(nowIso, DOC_BATCH_LIMIT)
    .all<{ id: string; namespace: string }>();

  let deletedVectors = 0;
  for (const doc of expired) {
    const { results: chunkRows } = await env.DB.prepare(
      "SELECT id FROM chunks WHERE doc_id = ?1 AND namespace = ?2",
    )
      .bind(doc.id, doc.namespace)
      .all<{ id: string }>();
    const ids = chunkRows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += VECTOR_DELETE_BATCH) {
      await env.VEC.deleteByIds(ids.slice(i, i + VECTOR_DELETE_BATCH));
      deletedVectors += Math.min(VECTOR_DELETE_BATCH, ids.length - i);
    }
    await env.DB.batch([
      env.DB.prepare(
        "DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?1 AND namespace = ?2)",
      ).bind(doc.id, doc.namespace),
      env.DB.prepare("DELETE FROM chunks WHERE doc_id = ?1 AND namespace = ?2").bind(doc.id, doc.namespace),
      env.DB.prepare("DELETE FROM document_expiry WHERE doc_id = ?1 AND namespace = ?2").bind(doc.id, doc.namespace),
      env.DB.prepare("DELETE FROM documents WHERE id = ?1 AND namespace = ?2").bind(doc.id, doc.namespace),
    ]);
  }

  const usageCutoff = new Date(now.getTime() - USAGE_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  const sessionCutoff = new Date(now.getTime() - SESSION_KEEP_MS).toISOString();
  const traceCutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const [uRes, sRes] = await env.DB.batch([
    env.DB.prepare("DELETE FROM usage WHERE day < ?1").bind(usageCutoff),
    env.DB.prepare("DELETE FROM sessions WHERE last_seen_at < ?1").bind(sessionCutoff),
    env.DB.prepare(
      "DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM conversations WHERE updated_at < ?1)",
    ).bind(sessionCutoff),
    env.DB.prepare("DELETE FROM conversations WHERE updated_at < ?1").bind(sessionCutoff),
    env.DB.prepare("DELETE FROM traces WHERE created_at < ?1").bind(traceCutoff),
  ]);

  return {
    expiredDocs: expired.length,
    deletedVectors,
    prunedUsage: uRes.meta?.changes ?? 0,
    prunedSessions: sRes.meta?.changes ?? 0,
  };
}
