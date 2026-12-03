import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { checkQuota } from "../src/quota";

const e = (o: Partial<Env> = {}) =>
  ({ ...env, ASK_PER_MINUTE: "100", ASK_PER_IP_DAY: "100", ASK_PER_DAY: "100", ...o }) as Env;
const req = (ip = "203.0.113.1") => new Request("https://ka.test/api/ask", { headers: { "cf-connecting-ip": ip } });
const NOW = new Date("2026-12-03T10:15:30Z");
const used = async (like: string) =>
  (await env.DB.prepare("SELECT COALESCE(SUM(count),0) AS n FROM usage WHERE key LIKE ?").bind(like).first<{ n: number }>())!.n;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM usage").run();
});

describe("checkQuota", () => {
  it("limits one IP per minute and resets in the next minute", async () => {
    const cfg = e({ ASK_PER_MINUTE: "2" });
    expect(await checkQuota(cfg, req(), NOW)).toBe("ok");
    expect(await checkQuota(cfg, req(), NOW)).toBe("ok");
    expect(await checkQuota(cfg, req(), NOW)).toBe("rate_limited");
    expect(await checkQuota(cfg, req("203.0.113.2"), NOW)).toBe("ok");
    expect(await checkQuota(cfg, req(), new Date("2026-12-03T10:16:00Z"))).toBe("ok");
  });

  it("limits one IP per day without using up the global budget with rejected calls", async () => {
    const cfg = e({ ASK_PER_IP_DAY: "2" });
    for (let i = 0; i < 2; i += 1) expect(await checkQuota(cfg, req(), NOW)).toBe("ok");
    for (let i = 0; i < 3; i += 1) expect(await checkQuota(cfg, req(), NOW)).toBe("ip_daily_limit");
    expect(await used("g|%")).toBe(2);
  });

  it("rate limited calls consume neither daily counter", async () => {
    const cfg = e({ ASK_PER_MINUTE: "1" });
    await checkQuota(cfg, req(), NOW);
    for (let i = 0; i < 4; i += 1) expect(await checkQuota(cfg, req(), NOW)).toBe("rate_limited");
    expect(await used("d|%")).toBe(1);
    expect(await used("g|%")).toBe(1);
  });

  it("caps all IPs together per UTC day", async () => {
    const cfg = e({ ASK_PER_DAY: "3" });
    for (let i = 1; i <= 3; i += 1) expect(await checkQuota(cfg, req(`198.51.100.${i}`), NOW)).toBe("ok");
    expect(await checkQuota(cfg, req("198.51.100.9"), NOW)).toBe("daily_limit");
    expect(await used("g|%")).toBe(3);
    expect(await checkQuota(cfg, req("198.51.100.9"), new Date("2026-12-04T00:00:01Z"))).toBe("ok");
  });

  it("does not store the raw IP", async () => {
    await checkQuota(e(), req("203.0.113.77"), NOW);
    expect(await used("%203.0.113.77%")).toBe(0);
  });

  it("falls back to the defaults (6 per minute) for missing or invalid values", async () => {
    const cfg = e({ ASK_PER_MINUTE: "-1" });
    for (let i = 0; i < 6; i += 1) expect(await checkQuota(cfg, req(), NOW)).toBe("ok");
    expect(await checkQuota(cfg, req(), NOW)).toBe("rate_limited");
  });
});

describe("POST /api/ask quota", () => {
  const ask = (cfg: Env, body: string) =>
    worker.fetch(
      new Request("https://ka.test/api/ask", {
        method: "POST",
        headers: { authorization: "Bearer test-staging-token", "cf-connecting-ip": "203.0.113.5" },
        body,
      }),
      cfg,
    );
  const noAi = { run: async () => { throw new Error("AI must not be called"); } } as unknown as Ai;

  it("answers 429 with Retry-After and never reaches AI", async () => {
    const cfg = e({ ASK_PER_MINUTE: "1", AI: noAi, LLM_API_KEY: "" });
    expect((await ask(cfg, '{"question":"q"}')).status).toBe(200);
    const res = await ask(cfg, '{"question":"q"}');
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual({ error: "rate_limited" });
  });

  it("does not count invalid bodies", async () => {
    const cfg = e({ ASK_PER_MINUTE: "1" });
    expect((await ask(cfg, "not json")).status).toBe(400);
    expect(await used("g|%")).toBe(0);
  });

  it("fails closed with 503 when the counter store fails", async () => {
    const broken = { prepare: () => { throw new Error("secret detail"); }, batch: async () => { throw new Error("secret detail"); } };
    const res = await ask(e({ DB: broken as unknown as D1Database, AI: noAi }), '{"question":"q"}');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "quota_unavailable" });
  });
});
