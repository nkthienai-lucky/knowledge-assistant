import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { llmChain, streamChain } from "../src/llm-chain";
import type { LlmConfig } from "../src/llm";

const base = { LLM_BASE_URL: "https://old.example/v1", LLM_API_KEY: "old-key", LLM_MODEL: "old-model" };
const e = (o: Partial<Env> = {}) => ({ ...env, ...base, GEMINI_API_KEY: "g-key", ...o }) as Env;
const cfg = (model: string): LlmConfig => ({ baseUrl: `https://${model}.example/v1`, apiKey: "k", model, timeoutMs: 1000 });
const sse = (...parts: string[]) =>
  new Response(parts.map((p) => `data: ${p}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const token = (t: string) => JSON.stringify({ choices: [{ delta: { content: t } }] });
const models = () => vi.mocked(globalThis.fetch).mock.calls.map((c) => JSON.parse(String(c[1]?.body)).model);
const collect = async (it: AsyncIterable<string>) => {
  let s = "";
  for await (const t of it) s += t;
  return s;
};

afterEach(() => vi.restoreAllMocks());

describe("llmChain", () => {
  it("puts both Gemini Flash-Lite models before the existing provider for an allowed corpus", () => {
    const chain = llmChain(e(), "public", true);
    expect(chain.map((c) => c.model)).toEqual(["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "old-model"]);
    expect(chain[0].baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(chain[0].apiKey).toBe("g-key");
  });

  it("never sends a corpus outside GEMINI_CORPORA to Gemini", () => {
    expect(llmChain(e(), "corpus", true).map((c) => c.model)).toEqual(["old-model"]);
    expect(llmChain(e({ GEMINI_CORPORA: "" }), "public", true).map((c) => c.model)).toEqual(["old-model"]);
  });

  it("works without a Gemini key or without the old provider", () => {
    expect(llmChain(e({ GEMINI_API_KEY: " " }), "public", true).map((c) => c.model)).toEqual(["old-model"]);
    expect(llmChain(e({ LLM_API_KEY: "" }), "corpus", true)).toEqual([]);
    expect(llmChain(e({ LLM_API_KEY: "", GEMINI_MODELS: "m1" }), "public", true).map((c) => c.model)).toEqual(["m1"]);
  });
});

describe("streamChain", () => {
  it("falls back on 429 and 503 before any token and reports the provider used", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(sse(token("ok"), "[DONE]"));
    const used: string[] = [];
    expect(await collect(streamChain([cfg("a"), cfg("b"), cfg("c")], [], undefined, undefined, (m) => used.push(m)))).toBe("ok");
    expect(models()).toEqual(["a", "b", "c"]);
    expect(used.at(-1)).toBe("c");
  });

  it("does not switch provider once tokens were sent", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sse(token("half")));
    await expect(collect(streamChain([cfg("a"), cfg("b")], []))).rejects.toMatchObject({ code: "stream_cut" });
    expect(models()).toEqual(["a"]);
  });

  it("throws the last error when every provider fails", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(new Response("", { status: 500 }));
    await expect(collect(streamChain([cfg("a"), cfg("b")], []))).rejects.toMatchObject({ code: "http_500" });
  });

  it("stops without trying the next provider when the caller aborted", async () => {
    const ctrl = new AbortController();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      ctrl.abort();
      throw new Error("aborted");
    });
    await expect(collect(streamChain([cfg("a"), cfg("b")], [], ctrl.signal))).rejects.toBeDefined();
    expect(models()).toEqual(["a"]);
  });
});

describe("POST /api/ask corpus", () => {
  const namespaces: string[] = [];
  const fakes = {
    AI: { run: async () => ({ data: [[1, 0, 0]] }) },
    VEC: {
      query: async (_v: number[], o: { namespace: string }) => {
        namespaces.push(o.namespace);
        return { matches: [{ id: "x", score: 1, metadata: { doc_id: "d", page_start: 1, page_end: 1, text: "T", open_license: true } }] };
      },
    },
    RERANK: "off",
  } as unknown as Partial<Env>;
  const ask = (body: object, o: Partial<Env> = {}) =>
    worker.fetch(
      new Request("https://ka.test/api/ask", {
        method: "POST",
        headers: { authorization: "Bearer test-staging-token" },
        body: JSON.stringify(body),
      }),
      e({ ...fakes, ...o }),
    );

  it("searches the requested corpus and answers the public one with Gemini", async () => {
    namespaces.length = 0;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(token("A [1]"), "[DONE]"));
    expect(await (await ask({ question: "q", corpus: "public" })).text()).toContain('"answer":"A [1]"');
    expect(namespaces).toEqual(["public"]);
    expect(models()).toEqual(["gemini-3.5-flash-lite"]);
  });

  it("defaults to DEFAULT_CORPUS, then to the book corpus, which stays off Gemini", async () => {
    namespaces.length = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => sse(token("A [1]"), "[DONE]"));
    await (await ask({ question: "q" })).text();
    await (await ask({ question: "q" }, { DEFAULT_CORPUS: "public" })).text();
    expect(namespaces).toEqual(["corpus", "public"]);
    expect(models()).toEqual(["old-model", "gemini-3.5-flash-lite"]);
  });

  it("rejects an unknown corpus", async () => {
    expect((await ask({ question: "q", corpus: "someone-else" })).status).toBe(400);
  });
});
