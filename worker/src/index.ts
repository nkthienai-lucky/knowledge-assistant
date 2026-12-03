import { handleAsk } from "./ask";
import { requireStagingToken } from "./auth";
import { handleDiagLlm } from "./diag";
import type { Env } from "./env";
import { json } from "./http";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);

    if (pathname === "/api/health" && req.method === "GET") {
      return json({ status: "ok" });
    }

    if (pathname === "/api" || pathname.startsWith("/api/")) {
      // Auth before routing: unknown paths return 401, not 404, without a token.
      const denied = await requireStagingToken(req, env);
      if (denied) return denied;

      if (pathname === "/api/ask" && req.method === "POST") return handleAsk(req, env);
      if (pathname === "/api/diag/llm" && req.method === "GET") return handleDiagLlm(env);
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
