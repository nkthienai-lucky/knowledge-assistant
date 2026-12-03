import { runAgent, type Scope } from "./agent";
import { sessionNamespace } from "./docs";
import type { Env } from "./env";
import { json } from "./http";
import { checkQuota } from "./quota";
import { sseResponse } from "./sse";

const MAX_CHAT_BODY_BYTES = 16_384;
const MAX_QUESTION_CHARS = 1000;
const HISTORY_LIMIT = 6;
const CONV_ID_RE = /^[0-9a-f-]{16,64}$/;

type ChatRequest = {
  question: string;
  conversationId: string;
  hasExistingConv: boolean;
  scope: Scope;
  invoiceContext: Record<string, unknown> | null;
};

async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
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

async function parseChatBody(req: Request): Promise<ChatRequest | Response> {
  const invalid = () => json({ error: "invalid_question" }, 400);
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_CHAT_BODY_BYTES)) return invalid();
  const bytes = await readCapped(req, MAX_CHAT_BODY_BYTES);
  if (bytes === null) return invalid();

  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return invalid();
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid();
  const obj = raw as Record<string, unknown>;
  if (typeof obj.question !== "string") return invalid();
  const q = obj.question.trim();
  const chars = [...q].length;
  if (chars === 0 || chars > MAX_QUESTION_CHARS) return invalid();

  let scope: Scope = "all";
  if (obj.scope !== undefined) {
    if (obj.scope !== "all" && obj.scope !== "public" && obj.scope !== "session") return invalid();
    scope = obj.scope;
  }

  let conversationId = crypto.randomUUID();
  let hasExistingConv = false;
  if (obj.conversationId !== undefined && obj.conversationId !== null && obj.conversationId !== "") {
    if (typeof obj.conversationId !== "string" || !CONV_ID_RE.test(obj.conversationId)) return invalid();
    conversationId = obj.conversationId;
    hasExistingConv = true;
  }

  let invoiceContext: Record<string, unknown> | null = null;
  if (obj.invoiceContext !== undefined && obj.invoiceContext !== null) {
    if (typeof obj.invoiceContext !== "object" || Array.isArray(obj.invoiceContext)) return invalid();
    invoiceContext = obj.invoiceContext as Record<string, unknown>;
  }

  return { question: q, conversationId, hasExistingConv, scope, invoiceContext };
}

async function refuseOverQuota(env: Env, req: Request): Promise<Response | null> {
  let result;
  try {
    result = await checkQuota(env, req);
  } catch {
    return json({ error: "quota_unavailable" }, 503);
  }
  if (result === "ok") return null;
  const res = json({ error: result }, 429);
  res.headers.set("retry-after", result === "rate_limited" ? "60" : "3600");
  return res;
}

export type ChatTraceHook = (info: {
  traceId: string;
  sessionId: string;
  model?: string;
  retrievalMs: number;
  llmMs: number;
  totalMs: number;
  toolCount: number;
  outcome: "done" | "abstained" | "error";
  errorCode?: string;
}) => Promise<void>;

export async function handleChat(
  req: Request,
  env: Env,
  sessionId: string,
  ctx?: ExecutionContext,
  onTrace?: ChatTraceHook,
): Promise<Response> {
  const parsed = await parseChatBody(req);
  if (parsed instanceof Response) return parsed;

  const refused = await refuseOverQuota(env, req);
  if (refused) return refused;

  const traceId = crypto.randomUUID();
  const ns = sessionNamespace(sessionId);
  const nowIso = new Date().toISOString();

  // Only query D1 when needed: skip session-doc check for scope="public", skip history on new conversations.
  const needSessCheck = parsed.scope !== "public";
  const stmts: D1PreparedStatement[] = [];
  if (needSessCheck) {
    stmts.push(
      env.DB.prepare(
        "SELECT count(*) AS cnt FROM documents d LEFT JOIN document_expiry e ON e.doc_id = d.id " +
          "WHERE d.namespace = ?1 AND (e.expires_at IS NULL OR e.expires_at > ?2)",
      ).bind(ns, nowIso),
    );
  }
  if (parsed.hasExistingConv) {
    stmts.push(
      env.DB.prepare(
        "SELECT m.role, m.content FROM chat_messages m " +
          "JOIN conversations c ON c.id = m.conversation_id " +
          "WHERE m.conversation_id = ?1 AND c.session_id = ?2 " +
          "ORDER BY m.created_at DESC LIMIT ?3",
      ).bind(parsed.conversationId, sessionId, HISTORY_LIMIT),
    );
  }

  let hasSessionDocs = false;
  let history: { role: "user" | "assistant"; content: string }[] = [];
  if (stmts.length > 0) {
    const batchRes = await env.DB.batch<{ cnt?: number; role?: string; content?: string }>(stmts);
    let idx = 0;
    if (needSessCheck) {
      hasSessionDocs = (batchRes[idx].results[0]?.cnt ?? 0) > 0;
      idx += 1;
    }
    if (parsed.hasExistingConv) {
      history = [...batchRes[idx].results]
        .reverse()
        .filter((r): r is { role: "user" | "assistant"; content: string } =>
          (r.role === "user" || r.role === "assistant") && typeof r.content === "string",
        );
    }
  }

  return sseResponse(async (sink) => {
    const started = performance.now();
    sink.send("meta", { conversationId: parsed.conversationId, traceId });
    const outcome = await runAgent(
      env,
      {
        question: parsed.question,
        sessionId,
        scope: parsed.scope,
        hasSessionDocs,
        history,
        invoiceContext: parsed.invoiceContext,
        traceId,
      },
      sink,
    );
    const totalMs = Math.round(performance.now() - started);

    const persist = async () => {
      const t1 = new Date().toISOString();
      const t2 = new Date(Date.now() + 1).toISOString();
      if (outcome.outcome !== "error" && outcome.answer) {
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO conversations(id, session_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?3) " +
              "ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at",
          ).bind(parsed.conversationId, sessionId, t1),
          env.DB.prepare("INSERT INTO chat_messages(id, conversation_id, role, content, created_at) VALUES (?1, ?2, 'user', ?3, ?4)").bind(
            crypto.randomUUID(),
            parsed.conversationId,
            parsed.question,
            t1,
          ),
          env.DB.prepare("INSERT INTO chat_messages(id, conversation_id, role, content, created_at) VALUES (?1, ?2, 'assistant', ?3, ?4)").bind(
            crypto.randomUUID(),
            parsed.conversationId,
            outcome.answer,
            t2,
          ),
        ]).catch(() => undefined);
      }
      if (onTrace) {
        await onTrace({
          traceId,
          sessionId,
          model: outcome.model,
          retrievalMs: outcome.retrievalMs,
          llmMs: outcome.llmMs,
          totalMs,
          toolCount: outcome.toolCount,
          outcome: outcome.outcome,
          errorCode: outcome.errorCode,
        }).catch(() => undefined);
      }
    };

    if (ctx) {
      ctx.waitUntil(persist());
    } else {
      await persist();
    }
  });
}
