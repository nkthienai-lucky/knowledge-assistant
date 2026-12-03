import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { checkQuota, rateKeyAddress } from "../src/quota";

const sse = () =>
  new Response('data: {"choices":[{"delta":{"content":"A [1]"}}]}\n\ndata: [DONE]\n\n', {
    headers: { "content-type": "text/event-stream" },
  });
const sent = () => vi.mocked(globalThis.fetch).mock.calls.map((c) => JSON.parse(String(c[1]?.body)).model);
const make = (open: unknown[], o: Partial<Env> = {}) =>
  ({
    ...env,
    LLM_BASE_URL: "https://old.example/v1",
    LLM_API_KEY: "k",
    LLM_MODEL: "old-model",
    GEMINI_API_KEY: "g",
    RERANK: "off",
    AI: { run: async () => ({ data: [[1, 0, 0]] }) },
    VEC: {
      query: async () => ({
        matches: open.map((flag, i) => ({
          id: `x${i}`,
          score: 1 - i / 10,
          metadata: { doc_id: "d", page_start: 1, page_end: 1, text: "T", open_license: flag },
        })),
      }),
    },
    ...o,
  }) as unknown as Env;
const ask = (e: Env, body: object) =>
  worker.fetch(
    new Request("https://ka.test/api/ask", {
      method: "POST",
      headers: { authorization: "Bearer test-staging-token" },
      body: JSON.stringify(body),
    }),
    e,
  );

// Braces: a returned spy would be run as the teardown hook.
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => sse());
});
afterEach(() => vi.restoreAllMocks());

describe("open-licence guard on the passages", () => {
  it("uses Gemini only when every passage is marked open_license", async () => {
    await (await ask(make([true, true]), { question: "q", corpus: "public" })).text();
    expect(sent()).toEqual(["gemini-3.5-flash-lite"]);
  });

  it.each([[[true, undefined]], [[false]], [["true"]]])("keeps %j away from Gemini", async (flags) => {
    await (await ask(make(flags), { question: "q", corpus: "public" })).text();
    expect(sent()).toEqual(["old-model"]);
  });
});

describe("allowed corpora", () => {
  const unset = { ALLOWED_CORPORA: undefined, DEFAULT_CORPUS: undefined };

  it("allows only the public corpus when ALLOWED_CORPORA is not set, and defaults to it", async () => {
    expect((await ask(make([true], unset), { question: "q", corpus: "corpus" })).status).toBe(400);
    expect((await ask(make([true], unset), { question: "q" })).status).toBe(200);
  });

  it("fails closed when DEFAULT_CORPUS is not an allowed corpus", async () => {
    const e = make([true], { ALLOWED_CORPORA: "public", DEFAULT_CORPUS: "corpus" });
    expect((await ask(e, { question: "q" })).status).toBe(400);
  });
});

describe("quota address key", () => {
  it("groups an IPv6 /64 and keeps IPv4 whole", () => {
    expect(rateKeyAddress("2001:db8:1:2:aaaa::1")).toBe(rateKeyAddress("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"));
    expect(rateKeyAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateKeyAddress("2001:db8:1:3::1")).not.toBe(rateKeyAddress("2001:db8:1:2::1"));
    expect(rateKeyAddress("203.0.113.9")).toBe("203.0.113.9");
    expect(rateKeyAddress("::ffff:203.0.113.9")).toBe("203.0.113.9");
  });

  it("counts two addresses of one /64 together", async () => {
    await env.DB.prepare("DELETE FROM usage").run();
    const cfg = { ...env, ASK_PER_MINUTE: "1" } as Env;
    const req = (ip: string) => new Request("https://ka.test", { headers: { "cf-connecting-ip": ip } });
    const now = new Date("2026-12-03T10:00:00Z");
    expect(await checkQuota(cfg, req("2001:db8::1"), now)).toBe("ok");
    expect(await checkQuota(cfg, req("2001:db8::2"), now)).toBe("rate_limited");
  });
});
