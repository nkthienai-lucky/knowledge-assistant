import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";

function makeProdEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    ENVIRONMENT: "production",
    SESSION_SECRET: "prod-secret-xyz",
    RERANK: "off",
    ...overrides,
  } as unknown as Env;
}

async function createSessionCookie(e: Env): Promise<string> {
  const res = await worker.fetch(new Request("https://ka.test/api/session", { method: "POST" }), e);
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM chat_messages"),
    env.DB.prepare("DELETE FROM conversations"),
    env.DB.prepare("DELETE FROM sessions"),
  ]);
});

afterEach(() => vi.restoreAllMocks());

describe("POST /api/chat and /api/invoice", () => {
  it("persists multi-turn history per session and isolates across sessions", async () => {
    const e = makeProdEnv();
    const cookieA = await createSessionCookie(e);
    const cookieB = await createSessionCookie(e);
    const convId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    const bodies: { messages: { role: string; content: string }[] }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: `Answer ${bodies.length}`, tool_calls: [] }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    // Turn 1
    const r1 = await worker.fetch(
      new Request("https://ka.test/api/chat", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({ question: "Xin chào", conversationId: convId }),
      }),
      e,
    );
    expect(r1.status).toBe(200);
    await r1.text();

    // Turn 2 in same session sees Turn 1 in history
    const r2 = await worker.fetch(
      new Request("https://ka.test/api/chat", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({ question: "Câu tiếp theo", conversationId: convId }),
      }),
      e,
    );
    expect(r2.status).toBe(200);
    await r2.text();
    expect(bodies[1].messages.some((m) => m.role === "user" && m.content === "Xin chào")).toBe(true);
    expect(bodies[1].messages.some((m) => m.role === "assistant" && m.content === "Answer 1")).toBe(true);

    // Session B using same conversationId sees NO history from Session A
    const r3 = await worker.fetch(
      new Request("https://ka.test/api/chat", {
        method: "POST",
        headers: { cookie: cookieB, "content-type": "application/json" },
        body: JSON.stringify({ question: "Session B?", conversationId: convId }),
      }),
      e,
    );
    await r3.text();
    expect(bodies[2].messages.some((m) => m.content === "Xin chào")).toBe(false);
  });

  it("/api/invoice forwards via VISION service binding and fails cleanly when unconfigured", async () => {
    const eUnset = makeProdEnv();
    const cookie = await createSessionCookie(eUnset);
    const missing = await worker.fetch(
      new Request("https://ka.test/api/invoice", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ data: btoa("img") }),
      }),
      eUnset,
    );
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ error: "vision_not_configured" });

    let capturedToken = "";
    const eWithVision = makeProdEnv({
      VISION_INTERNAL_TOKEN: "vis-tok",
      VISION: {
        async fetch(req: Request) {
          capturedToken = req.headers.get("x-internal-token") ?? "";
          return new Response(JSON.stringify({ structured: { total: "250000" } }), { status: 200 });
        },
      } as unknown as Fetcher,
    });
    const ok = await worker.fetch(
      new Request("https://ka.test/api/invoice", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ data: btoa("img"), schemaId: "receipt_v1" }),
      }),
      eWithVision,
    );
    expect(ok.status).toBe(200);
    expect(capturedToken).toBe("vis-tok");
    expect(await ok.json()).toEqual({ structured: { total: "250000" } });
  });
});
