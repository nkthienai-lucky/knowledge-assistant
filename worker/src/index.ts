import { requireStagingToken } from "./auth";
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
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
