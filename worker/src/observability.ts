import type { Env } from "./env";
import { json } from "./http";
import { sessionHash } from "./session";

export type TraceRecord = {
  traceId: string;
  sessionHash: string;
  route: string;
  model?: string;
  retrievalMs: number;
  llmMs: number;
  totalMs: number;
  toolCount: number;
  outcome: "done" | "abstained" | "error";
  errorCode?: string;
  createdAt: string;
};

const TRACE_ID_RE = /^[0-9a-f-]{16,64}$/;
const MAX_NOTE_CHARS = 300;
const LANGFUSE_TIMEOUT_MS = 3000;

/** Metadata-only Langfuse payload: never includes question, answer, passage text, or filenames. */
export function buildLangfusePayload(trace: TraceRecord) {
  return {
    batch: [
      {
        id: crypto.randomUUID(),
        type: "trace-create",
        timestamp: trace.createdAt,
        body: {
          id: trace.traceId,
          name: trace.route,
          userId: trace.sessionHash,
          tags: [trace.outcome, ...(trace.model ? [trace.model] : [])],
          metadata: {
            route: trace.route,
            model: trace.model ?? null,
            retrievalMs: trace.retrievalMs,
            llmMs: trace.llmMs,
            totalMs: trace.totalMs,
            toolCount: trace.toolCount,
            outcome: trace.outcome,
            errorCode: trace.errorCode ?? null,
          },
        },
      },
    ],
  };
}

export async function recordTrace(env: Env, trace: TraceRecord): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO traces(id, session_hash, route, model, retrieval_ms, llm_ms, total_ms, tool_count, outcome, error_code, created_at) " +
      "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
  )
    .bind(
      trace.traceId,
      trace.sessionHash,
      trace.route,
      trace.model ?? null,
      trace.retrievalMs,
      trace.llmMs,
      trace.totalMs,
      trace.toolCount,
      trace.outcome,
      trace.errorCode ?? null,
      trace.createdAt,
    )
    .run()
    .catch(() => undefined);

  const pk = env.LANGFUSE_PUBLIC_KEY?.trim();
  const sk = env.LANGFUSE_SECRET_KEY?.trim();
  if (pk && sk) {
    const base = (env.LANGFUSE_BASE_URL?.trim() || "https://cloud.langfuse.com").replace(/\/+$/, "");
    const auth = btoa(`${pk}:${sk}`);
    await globalThis
      .fetch(`${base}/api/public/ingestion`, {
        method: "POST",
        headers: {
          authorization: `Basic ${auth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(buildLangfusePayload(trace)),
        signal: AbortSignal.timeout(LANGFUSE_TIMEOUT_MS),
        redirect: "error",
      })
      .catch(() => undefined);
  }
}

export async function handleFeedback(req: Request, env: Env, sessionId: string): Promise<Response> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "invalid_feedback" }, 400);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return json({ error: "invalid_feedback" }, 400);
  }
  const obj = raw as { traceId?: unknown; rating?: unknown; note?: unknown };
  if (typeof obj.traceId !== "string" || !TRACE_ID_RE.test(obj.traceId)) {
    return json({ error: "invalid_feedback" }, 400);
  }
  if (obj.rating !== "up" && obj.rating !== "down") {
    return json({ error: "invalid_feedback" }, 400);
  }
  let note: string | null = null;
  if (obj.note !== undefined && obj.note !== null) {
    if (typeof obj.note !== "string") return json({ error: "invalid_feedback" }, 400);
    const trimmed = obj.note.trim();
    if (trimmed.length > MAX_NOTE_CHARS) return json({ error: "invalid_feedback" }, 400);
    if (trimmed.length > 0) note = trimmed;
  }

  const id = crypto.randomUUID();
  const sHash = await sessionHash(sessionId);
  await env.DB.prepare(
    "INSERT INTO feedback(id, trace_id, session_hash, rating, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
  )
    .bind(id, obj.traceId, sHash, obj.rating, note, new Date().toISOString())
    .run();

  return json({ recorded: true, id }, 201);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function handleStats(env: Env): Promise<Response> {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const [traceRes, docRes, fbRes] = await env.DB.batch<{
    total_ms?: number;
    outcome?: string;
    pub_cnt?: number;
    up_cnt?: number;
    rating?: string;
    cnt?: number;
  }>([
    env.DB.prepare("SELECT total_ms, outcome FROM traces WHERE created_at >= ?1 ORDER BY total_ms ASC").bind(since),
    env.DB.prepare(
      "SELECT SUM(CASE WHEN namespace = 'public' THEN 1 ELSE 0 END) AS pub_cnt, " +
        "SUM(CASE WHEN namespace LIKE 'sess:%' THEN 1 ELSE 0 END) AS up_cnt FROM documents",
    ),
    env.DB.prepare("SELECT rating, count(*) AS cnt FROM feedback GROUP BY rating"),
  ]);

  const rows = traceRes.results;
  const totals = rows.map((r) => Number(r.total_ms ?? 0));
  const errors = rows.filter((r) => r.outcome === "error").length;
  const requests24h = rows.length;
  const pubDocs = Number(docRes.results[0]?.pub_cnt ?? 0);
  const uploadedDocs = Number(docRes.results[0]?.up_cnt ?? 0);

  let feedbackUp = 0;
  let feedbackDown = 0;
  for (const r of fbRes.results) {
    if (r.rating === "up") feedbackUp = Number(r.cnt ?? 0);
    if (r.rating === "down") feedbackDown = Number(r.cnt ?? 0);
  }

  return json({
    requests24h,
    p50Ms: percentile(totals, 50),
    p95Ms: percentile(totals, 95),
    errorRate: requests24h > 0 ? Number((errors / requests24h).toFixed(4)) : 0,
    publicDocs: pubDocs,
    uploadedDocs,
    feedbackUp,
    feedbackDown,
  });
}
