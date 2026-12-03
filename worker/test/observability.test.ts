import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { buildLangfusePayload, recordTrace } from "../src/observability";

function prodEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    ENVIRONMENT: "production",
    SESSION_SECRET: "prod-secret-xyz",
    ...overrides,
  } as unknown as Env;
}

async function createSessionCookie(e: Env): Promise<string> {
  const res = await worker.fetch(new Request("https://ka.test/api/session", { method: "POST" }), e);
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM feedback"),
    env.DB.prepare("DELETE FROM traces"),
    env.DB.prepare("DELETE FROM documents"),
    env.DB.prepare("DELETE FROM sessions"),
  ]);
});

afterEach(() => vi.restoreAllMocks());

describe("observability, feedback, and stats", () => {
  it("Langfuse payload contains strictly metadata and never user content", () => {
    const payload = buildLangfusePayload({
      traceId: "tr-1",
      sessionHash: "abc123",
      route: "/api/chat",
      model: "gemini-3.5-flash-lite",
      retrievalMs: 120,
      llmMs: 900,
      totalMs: 1050,
      toolCount: 1,
      outcome: "done",
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    const keys = JSON.stringify(payload);
    expect(keys).not.toContain("question");
    expect(keys).not.toContain("answer");
    expect(keys).not.toContain("contexts");
    expect(keys).not.toContain("input");
    expect(keys).not.toContain("output");
    expect(payload.batch[0].body.metadata).toMatchObject({
      route: "/api/chat",
      retrievalMs: 120,
      llmMs: 900,
      totalMs: 1050,
      toolCount: 1,
      outcome: "done",
    });
  });

  it("recordTrace writes D1 traces and ignores Langfuse network failures", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    await recordTrace(
      prodEnv({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" }),
      {
        traceId: "11111111-1111-4111-8111-111111111111",
        sessionHash: "h1",
        route: "/api/chat",
        model: "m1",
        retrievalMs: 50,
        llmMs: 400,
        totalMs: 460,
        toolCount: 1,
        outcome: "done",
        createdAt: new Date().toISOString(),
      },
    );
    const row = await env.DB.prepare("SELECT id, total_ms, outcome FROM traces").first<{ id: string; total_ms: number; outcome: string }>();
    expect(row).toEqual({ id: "11111111-1111-4111-8111-111111111111", total_ms: 460, outcome: "done" });
  });

  it("POST /api/feedback records rating and GET /api/stats aggregates P50/P95 and counts", async () => {
    const e = prodEnv();
    const cookie = await createSessionCookie(e);
    const now = new Date().toISOString();

    await env.DB.batch([
      env.DB.prepare("INSERT INTO documents VALUES ('pub1', 'public', 'OER', 's', 'CC-BY-4.0', 20, ?1)").bind(now),
      env.DB.prepare("INSERT INTO traces VALUES ('t1', 'h', '/api/chat', 'm', 10, 100, 200, 1, 'done', NULL, ?1)").bind(now),
      env.DB.prepare("INSERT INTO traces VALUES ('t2', 'h', '/api/chat', 'm', 10, 100, 500, 1, 'done', NULL, ?1)").bind(now),
      env.DB.prepare("INSERT INTO traces VALUES ('t3', 'h', '/api/chat', 'm', 10, 100, 1000, 1, 'error', 'timeout', ?1)").bind(now),
    ]);

    const fb = await worker.fetch(
      new Request("https://ka.test/api/feedback", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ traceId: "11111111-1111-4111-8111-111111111111", rating: "down", note: "sai trang" }),
      }),
      e,
    );
    expect(fb.status).toBe(201);

    const statsRes = await worker.fetch(new Request("https://ka.test/api/stats"), e);
    expect(statsRes.status).toBe(200);
    expect(await statsRes.json()).toEqual({
      requests24h: 3,
      p50Ms: 500,
      p95Ms: 1000,
      errorRate: 0.3333,
      publicDocs: 1,
      uploadedDocs: 0,
      feedbackUp: 0,
      feedbackDown: 1,
    });
  });
});
