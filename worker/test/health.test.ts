import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("health and schema", () => {
  it("GET /api/health returns 200 {status:'ok'} without a token", async () => {
    const res = await SELF.fetch("https://ka.test/api/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("applies the D1 migration including the FTS5 table", async () => {
    const rows = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE name IN ('documents','chunks','chunks_fts') ORDER BY name",
    ).all<{ name: string }>();
    expect(rows.results.map((r) => r.name)).toEqual(["chunks", "chunks_fts", "documents"]);
  });
});
