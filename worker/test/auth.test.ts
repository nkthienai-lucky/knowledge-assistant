import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { requireStagingToken } from "../src/auth";

const base = "https://ka.test";
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

describe("staging token", () => {
  it("POST /api/ask without a token returns 401", async () => {
    const res = await SELF.fetch(`${base}/api/ask`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("a wrong token of the same length returns 401", async () => {
    const res = await SELF.fetch(`${base}/api/ask`, {
      method: "POST",
      headers: bearer("test-staging-tokeX"),
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("a wrong token of a different length returns 401", async () => {
    for (const t of ["x", "test-staging-token-and-more", ""]) {
      const res = await SELF.fetch(`${base}/api/ask`, { method: "POST", headers: bearer(t), body: "{}" });
      expect(res.status).toBe(401);
    }
  });

  it("a non-Bearer scheme returns 401", async () => {
    const res = await SELF.fetch(`${base}/api/ask`, {
      method: "POST",
      headers: { authorization: "Basic test-staging-token" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });

  it("every other /api path requires the token before 404", async () => {
    const res = await SELF.fetch(`${base}/api/nope`);
    expect(res.status).toBe(401);
  });

  it("an unknown authenticated route returns 404 JSON", async () => {
    const res = await SELF.fetch(`${base}/api/nope`, { headers: bearer("test-staging-token") });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("a valid token on /api/ask reaches the route (empty object -> 400)", async () => {
    const res = await SELF.fetch(`${base}/api/ask`, {
      method: "POST",
      headers: bearer("test-staging-token"),
      body: "{}",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_question" });
  });

  it("health stays open even with a bad token", async () => {
    const res = await SELF.fetch(`${base}/api/health`, { headers: bearer("wrong") });
    expect(res.status).toBe(200);
  });
});

describe("requireStagingToken (direct call)", () => {
  it("fails closed when STAGING_TOKEN is empty, whitespace-only or undefined", async () => {
    for (const token of ["", "   ", "\t\n", undefined]) {
      const req = new Request("https://ka.test/api/ask", { headers: bearer("x") });
      const res = await requireStagingToken(req, { ...env, STAGING_TOKEN: token as unknown as string });
      expect(res?.status).toBe(401);
    }
  });

  it("returns null for the right token", async () => {
    const req = new Request("https://ka.test/api/ask", { headers: bearer("test-staging-token") });
    expect(await requireStagingToken(req, env)).toBeNull();
  });
});
