import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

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

  it("a valid token on /api/ask gets 404 until the route exists", async () => {
    const res = await SELF.fetch(`${base}/api/ask`, {
      method: "POST",
      headers: bearer("test-staging-token"),
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  it("health stays open even with a bad token", async () => {
    const res = await SELF.fetch(`${base}/api/health`, { headers: bearer("wrong") });
    expect(res.status).toBe(200);
  });
});
