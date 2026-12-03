import { handleAsk } from "./ask";
import { requireStagingToken } from "./auth";
import { handleChat } from "./chat";
import { runCleanup } from "./cleanup";
import { handleDiagLlm } from "./diag";
import { handleDeleteDoc, handleListDocs, handleUploadDocs } from "./docs";
import type { Env } from "./env";
import { json } from "./http";
import { handleFeedback, handleStats, recordTrace } from "./observability";
import { handleCreateSession, readSessionId, requireSession, sessionHash } from "./session";
import { handleInvoiceAnalyze, handleInvoiceStatus } from "./tools/invoice";

export default {
  async fetch(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);

    if (pathname === "/api/health" && req.method === "GET") {
      return json({ status: "ok" });
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      // Staging requires Bearer token on every /api/* route (except /api/health).
      if (env.ENVIRONMENT === "staging") {
        const denied = await requireStagingToken(req, env);
        if (denied) return denied;
      }

      if (pathname === "/api/session" && req.method === "POST") {
        return handleCreateSession(req, env);
      }

      if (pathname === "/api/docs" && req.method === "GET") {
        const sid = await readSessionId(req, env);
        return handleListDocs(env, sid);
      }

      if (pathname === "/api/docs/upload" && req.method === "POST") {
        const s = await requireSession(req, env);
        if (s instanceof Response) return s;
        return handleUploadDocs(req, env, s.sessionId);
      }

      if (pathname.startsWith("/api/docs/") && req.method === "DELETE") {
        const docId = decodeURIComponent(pathname.slice("/api/docs/".length));
        if (!docId || docId.includes("/")) return json({ error: "not_found" }, 404);
        const s = await requireSession(req, env);
        if (s instanceof Response) return s;
        return handleDeleteDoc(env, s.sessionId, docId);
      }

      if (pathname === "/api/ask" && req.method === "POST") {
        if (env.ENVIRONMENT === "production") {
          const s = await requireSession(req, env);
          if (s instanceof Response) return s;
        }
        return handleAsk(req, env);
      }

      if (pathname === "/api/chat" && req.method === "POST") {
        const s = await requireSession(req, env);
        if (s instanceof Response) return s;
        return handleChat(req, env, s.sessionId, ctx, async (info) => {
          await recordTrace(env, {
            traceId: info.traceId,
            sessionHash: await sessionHash(info.sessionId),
            route: "/api/chat",
            model: info.model,
            retrievalMs: info.retrievalMs,
            llmMs: info.llmMs,
            totalMs: info.totalMs,
            toolCount: info.toolCount,
            outcome: info.outcome,
            errorCode: info.errorCode,
            createdAt: new Date().toISOString(),
          });
        });
      }

      if (pathname === "/api/feedback" && req.method === "POST") {
        const s = await requireSession(req, env);
        if (s instanceof Response) return s;
        return handleFeedback(req, env, s.sessionId);
      }

      if (pathname === "/api/stats" && req.method === "GET") {
        return handleStats(env);
      }

      if (pathname === "/api/invoice/status" && req.method === "GET") {
        const s = await requireSession(req, env);
        if (s instanceof Response) return s;
        return handleInvoiceStatus(env);
      }

      if (pathname === "/api/invoice" && req.method === "POST") {
        const s = await requireSession(req, env);
        if (s instanceof Response) return s;
        return handleInvoiceAnalyze(req, env);
      }

      if (pathname === "/api/diag/llm" && req.method === "GET") {
        return handleDiagLlm(env);
      }

      return json({ error: "not_found" }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(req);
    }
    return json({ error: "not_found" }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCleanup(env));
  },
} satisfies ExportedHandler<Env>;
