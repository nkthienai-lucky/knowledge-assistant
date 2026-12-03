import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { ABSTAIN } from "../src/prompt";
import { createSignedCookieHeader } from "../src/session";

// Captured before any test fakes timers: vi.waitFor would advance fake time while polling.
const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  for (let waited = 0; !cond(); waited += 5) {
    if (waited > ms) throw new Error("condition not met");
    await realSleep(5);
  }
}


const TOKEN = "test-staging-token";
const enc = new TextEncoder();
const dec = new TextDecoder();

type Match = { id: string; score: number };
type Ev = { event: string; data: unknown };

interface Fakes {
  vectors?: Match[];
  rerank?: (text: string) => number;
  aiThrows?: boolean;
  vecThrows?: boolean;
  dbThrows?: boolean;
}

function makeEnv(fakes: Fakes = {}, overrides: Partial<Env> = {}) {
  const sql: string[] = [];
  const AI = {
    async run(model: string, input: { contexts?: { text: string }[] }) {
      if (fakes.aiThrows) throw new Error("AI exploded with secret detail");
      if (model.includes("embedding")) return { data: [[1, 0, 0]] };
      const contexts = input.contexts ?? [];
      const score = fakes.rerank ?? (() => 0.5);
      return { response: contexts.map((c, id) => ({ id, score: score(c.text) })) };
    },
  };
  const VEC = {
    async query() {
      if (fakes.vecThrows) throw new Error("VEC exploded");
      return { matches: fakes.vectors ?? [] };
    },
  };
  const DB = {
    prepare(s: string) {
      // The quota counters keep working so dbThrows exercises retrieval.
      if (fakes.dbThrows && !s.includes("usage")) throw new Error("D1 exploded");
      if (!s.includes("usage")) sql.push(s);
      return env.DB.prepare(s);
    },
    batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
  };
  return { env: { ...env, AI, VEC, DB, ...overrides } as unknown as Env, sql };
}

async function seed(rows: { id: string; text: string; page?: number }[]) {
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("INSERT OR IGNORE INTO documents VALUES ('doc1', 'corpus', 't', 's', 'l', 1, '2026-12-02')"),
  ];
  rows.forEach((r, i) => {
    const page = r.page ?? i + 1;
    stmts.push(
      env.DB.prepare("INSERT INTO chunks VALUES (?, 'doc1', 'corpus', ?, ?, ?, ?)").bind(r.id, i, page, page, r.text),
      env.DB.prepare("INSERT INTO chunks_fts(chunk_id, namespace, text) VALUES (?, 'corpus', ?)").bind(r.id, r.text),
    );
  });
  await env.DB.batch(stmts);
}

/** Five passages in namespace "corpus", c0 scores highest. */
async function fivePassages(fakes: Partial<Fakes> = {}, overrides: Partial<Env> = {}) {
  await seed(Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, text: `passage ${i} ${"x".repeat(400)}` })));
  return makeEnv(
    {
      vectors: Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, score: 1 - i / 10 })),
      rerank: (t) => 1 - Number(t.split(" ")[1]) / 10,
      ...fakes,
    },
    overrides,
  );
}

function ask(body: unknown, init: { raw?: string; headers?: Record<string, string> } = {}) {
  return new Request("https://ka.test/api/ask", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...init.headers },
    body: init.raw ?? JSON.stringify(body),
  });
}

const call = (req: Request, e: Env) => worker.fetch(req, e);

function parse(text: string): Ev[] {
  return text
    .split("\n\n")
    .filter((b) => b !== "")
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))!.slice(7);
      const data = JSON.parse(lines.find((l) => l.startsWith("data: "))!.slice(6));
      return { event, data };
    });
}

async function events(res: Response): Promise<Ev[]> {
  return parse(await res.text());
}

/** OpenAI-style SSE body; `stall` keeps it open after the chunks. */
function llmBody(chunks: string[], opts: { stall?: boolean } = {}) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(enc.encode(ch));
        if (!opts.stall) c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const delta = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\n`;
const DONE = "data: [DONE]\n\n";

/** Reads SSE events incrementally from a live response body. */
class EventReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private queue: Ev[] = [];
  constructor(res: Response) {
    this.reader = res.body!.getReader();
  }
  async next(): Promise<Ev | null> {
    while (this.queue.length === 0) {
      const { done, value } = await this.reader.read();
      if (done) return null;
      this.buf += dec.decode(value, { stream: true });
      const cut = this.buf.lastIndexOf("\n\n");
      if (cut >= 0) {
        this.queue.push(...parse(this.buf.slice(0, cut + 2)));
        this.buf = this.buf.slice(cut + 2);
      }
    }
    return this.queue.shift()!;
  }
  cancel() {
    return this.reader.cancel();
  }
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM chunks_fts"),
    env.DB.prepare("DELETE FROM chunks"),
    env.DB.prepare("DELETE FROM documents"),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("POST /api/ask", () => {
  it("logs phase durations and counts without logging user content", async () => {
    const { env: e } = await fivePassages();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("Câu trả lời [1]"), DONE]));
    const log = vi.spyOn(console, "info").mockImplementation(() => {});

    const evs = await events(await call(ask({ question: "private question text" }), e));

    expect(evs.at(-1)?.event).toBe("done");
    expect(log).toHaveBeenCalledTimes(1);
    const record = JSON.parse(String(log.mock.calls[0][0])) as Record<string, unknown>;
    expect(record).toMatchObject({
      route: "/api/ask",
      mode: "v2a",
      phases: { retrieveMs: expect.any(Number), llmStreamMs: expect.any(Number), finalizeMs: expect.any(Number) },
      passageCount: 5,
      outcome: "done",
    });
    expect(JSON.stringify(record)).not.toContain("private question text");
    expect(JSON.stringify(record)).not.toContain("Câu trả lời");
  });

  it("streams sources -> token... -> done in order", async () => {
    const { env: e } = await fivePassages();
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(llmBody([delta("Câu trả lời "), delta("[1]"), delta(" và [2]."), DONE]));
    const res = await call(ask({ question: "  hỏi gì đó  " }), e);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const evs = await events(res);
    expect(evs.map((x) => x.event)).toEqual(["sources", "token", "token", "token", "done"]);

    const sources = evs[0].data as { n: number; chunkId: string; docId: string; pageStart: number; pageEnd: number; excerpt: string }[];
    expect(sources.map((s) => [s.n, s.chunkId])).toEqual([
      [1, "c0"],
      [2, "c1"],
      [3, "c2"],
      [4, "c3"],
      [5, "c4"],
    ]);
    expect(sources[0]).toMatchObject({ docId: "doc1", pageStart: 1, pageEnd: 1 });
    for (const s of sources) expect(s.excerpt.length).toBeLessThanOrEqual(300);
    expect(sources[0].excerpt.startsWith("passage 0 ")).toBe(true);

    expect(evs.slice(1, 4).map((x) => (x.data as { t: string }).t)).toEqual(["Câu trả lời ", "[1]", " và [2]."]);
    expect(evs[4].data).toEqual({ abstained: false, cited: [1, 2], answer: "Câu trả lời [1] và [2].", model: "test-model" });

    // The LLM got the configured model, the passages and the trimmed question.
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://llm.invalid/v1/chat/completions");
    const body = JSON.parse(init.body as string) as { model: string; messages: { content: string }[] };
    expect(body.model).toBe("test-model");
    expect(body.messages[1].content).toContain('<document n="5"');
    expect(body.messages[1].content.endsWith("Câu hỏi: hỏi gì đó")).toBe(true);
  });

  it("excerpt never splits a surrogate pair", async () => {
    await seed([{ id: "c0", text: "a".repeat(299) + "😀" + "b" }]);
    const { env: e } = makeEnv({ vectors: [{ id: "c0", score: 1 }] });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("x [1]"), DONE]));
    const evs = await events(await call(ask({ question: "q" }), e));
    expect((evs[0].data as { excerpt: string }[])[0].excerpt).toBe("a".repeat(299));
  });

  it("no passages -> done.abstained without calling LLM", async () => {
    const { env: e } = makeEnv({ vectors: [] });
    const spy = vi.spyOn(globalThis, "fetch");
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs).toEqual([
      { event: "sources", data: [] },
      { event: "done", data: { abstained: true, cited: [], answer: ABSTAIN } },
    ]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("top score below ABSTAIN_MIN_SCORE -> abstained", async () => {
    const { env: e } = await fivePassages({ rerank: () => 0.2 }, { ABSTAIN_MIN_SCORE: "0.3" });
    const spy = vi.spyOn(globalThis, "fetch");
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs).toEqual([
      { event: "sources", data: [] },
      { event: "done", data: { abstained: true, cited: [], answer: ABSTAIN } },
    ]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("top score equal to ABSTAIN_MIN_SCORE is answered", async () => {
    const { env: e } = await fivePassages({ rerank: () => 0.3 }, { ABSTAIN_MIN_SCORE: "0.3" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("x [1]"), DONE]));
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs.at(-1)).toEqual({ event: "done", data: { abstained: false, cited: [1], answer: "x [1]", model: "test-model" } });
  });

  it("non-numeric ABSTAIN_MIN_SCORE fails closed with an internal error and no LLM call", async () => {
    const { env: e } = await fivePassages({}, { ABSTAIN_MIN_SCORE: "abc" });
    const spy = vi.spyOn(globalThis, "fetch");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs).toEqual([{ event: "error", data: { code: "internal" } }]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("LLM 503 mid-request -> error event then stream closes", async () => {
    const { env: e } = await fivePassages();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream body passage 0", { status: 503 }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs.map((x) => x.event)).toEqual(["sources", "error"]);
    expect(evs[1].data).toEqual({ code: "http_503" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("upstream");
    expect(JSON.stringify(log.mock.calls)).toContain("http_503");
  });

  it("stream cut after tokens -> tokens then error stream_cut, no done", async () => {
    const { env: e } = await fivePassages();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("partial")]));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs.map((x) => x.event)).toEqual(["sources", "token", "error"]);
    expect(evs[2].data).toEqual({ code: "stream_cut" });
  });

  it("answer citing [9] of 5 sources -> done.abstained, answer === ABSTAIN", async () => {
    const { env: e } = await fivePassages();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("Bịa ra [9]."), DONE]));
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs.at(-1)).toEqual({ event: "done", data: { abstained: true, cited: [], answer: ABSTAIN, model: "test-model" } });
  });

  it("model returning ABSTAIN -> done.abstained with ABSTAIN", async () => {
    const { env: e } = await fivePassages();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta(ABSTAIN), DONE]));
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs.at(-1)).toEqual({ event: "done", data: { abstained: true, cited: [], answer: ABSTAIN, model: "test-model" } });
  });

  it("finish_reason length -> done.truncated true", async () => {
    const { env: e } = await fivePassages();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("Cắt ngang [1]", "length"), DONE]));
    const evs = await events(await call(ask({ question: "q" }), e));
    expect(evs.at(-1)).toEqual({
      event: "done",
      data: { abstained: false, cited: [1], answer: "Cắt ngang [1]", truncated: true, model: "test-model" },
    });
  });

  it("emits ping when LLM is silent for 15s (fake timers), then times out at 30s and clears every timer", async () => {
    const { env: e } = await fivePassages();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let llmSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      llmSignal = (init as RequestInit).signal as AbortSignal;
      return llmBody([], { stall: true });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = new EventReader(await call(ask({ question: "q" }), e));
    expect((await r.next())?.event).toBe("sources");
    await until(() => llmSignal !== undefined);

    await vi.advanceTimersByTimeAsync(14_999);
    const pending = r.next();
    expect(await Promise.race([pending, realSleep(30).then(() => "nothing yet")])).toBe("nothing yet");
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ event: "ping", data: {} });

    await vi.advanceTimersByTimeAsync(15_000); // 30s since the LLM request: idle timeout
    const rest: Ev[] = [];
    for (let ev = await r.next(); ev; ev = await r.next()) rest.push(ev);
    expect(rest.at(-1)).toEqual({ event: "error", data: { code: "timeout" } });
    expect(rest.filter((x) => x.event !== "ping" && x.event !== "error")).toEqual([]);
    expect(llmSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("client disconnect aborts the LLM request and clears every timer", async () => {
    const { env: e } = await fivePassages();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    let llmSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      llmSignal = (init as RequestInit).signal as AbortSignal;
      return llmBody([delta("a")], { stall: true });
    });
    const r = new EventReader(await call(ask({ question: "q" }), e));
    expect((await r.next())?.event).toBe("sources");
    expect((await r.next())?.event).toBe("token");
    await r.cancel();
    await until(() => llmSignal?.aborted === true);
    await until(() => vi.getTimerCount() === 0);
  });

  it("LLM not configured -> error llm_not_configured, without naming the missing value", async () => {
    for (const key of ["LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY"] as const) {
      const { env: e } = await fivePassages({}, { [key]: " " });
      const spy = vi.spyOn(globalThis, "fetch");
      vi.spyOn(console, "error").mockImplementation(() => {});
      const text = await (await call(ask({ question: "q" }), e)).text();
      expect(parse(text)).toEqual([{ event: "error", data: { code: "llm_not_configured" } }]);
      expect(text).not.toContain(key);
      expect(spy).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      await env.DB.batch([env.DB.prepare("DELETE FROM chunks_fts"), env.DB.prepare("DELETE FROM chunks"), env.DB.prepare("DELETE FROM documents")]);
    }
  });

  for (const dep of ["aiThrows", "vecThrows", "dbThrows"] as const) {
    it(`retrieval failure (${dep}) -> error retrieval_failed, no details`, async () => {
      const { env: e } = await fivePassages({ [dep]: true });
      const spy = vi.spyOn(globalThis, "fetch");
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const text = await (await call(ask({ question: "q" }), e)).text();
      expect(parse(text)).toEqual([{ event: "error", data: { code: "retrieval_failed" } }]);
      expect(text).not.toContain("exploded");
      expect(JSON.stringify(log.mock.calls)).not.toContain("exploded");
      expect(JSON.stringify(log.mock.calls)).toContain("retrieval_failed");
      expect(spy).not.toHaveBeenCalled();
    });
  }

  it("unexpected (non-LlmError) failure -> error internal, no details", async () => {
    const { env: e } = await fivePassages();
    // A response-like object whose body getter throws: the error escapes streamChat unwrapped.
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      get body(): never {
        throw new Error("weird internal detail");
      },
    } as unknown as Response);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const text = await (await call(ask({ question: "q" }), e)).text();
    expect(parse(text).at(-1)).toEqual({ event: "error", data: { code: "internal" } });
    expect(text).not.toContain("weird");
    expect(JSON.stringify(log.mock.calls)).not.toContain("weird");
  });

  it("uses env.RETRIEVAL_MODE by default and honours mode v2b", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => llmBody([delta("x [1]"), DONE]));
    const a = await fivePassages();
    await events(await call(ask({ question: "q" }), a.env));
    expect(a.sql.some((s) => s.includes("chunks_fts"))).toBe(false);

    const b = makeEnv({ vectors: [{ id: "c0", score: 1 }] });
    await events(await call(ask({ question: "q", mode: "v2b" }), b.env));
    expect(b.sql.some((s) => s.includes("chunks_fts"))).toBe(true);

    const c = makeEnv({ vectors: [{ id: "c0", score: 1 }] }, { RETRIEVAL_MODE: "v2b" });
    await events(await call(ask({ question: "q" }), c.env));
    expect(c.sql.some((s) => s.includes("chunks_fts"))).toBe(true);
  });

  describe("body validation -> 400 invalid_question", () => {
    const bad: [string, Request][] = [
      ["question of 1001 chars", ask({ question: "a".repeat(1001) })],
      ["whitespace-only question", ask({ question: "   \n " })],
      ["empty question", ask({ question: "" })],
      ["missing question", ask({})],
      ["non-string question", ask({ question: 42 })],
      ["non-JSON body", ask(null, { raw: "{not json" })],
      ["JSON array body", ask([{ question: "q" }])],
      ["JSON null body", ask(null, { raw: "null" })],
      ["unknown mode", ask({ question: "q", mode: "v3" })],
      ["body over 8 KB", ask({ question: "q", pad: "x".repeat(8200) })],
      ["Content-Length over 8 KB", ask({ question: "q" }, { headers: { "content-length": "9000" } })],
    ];
    for (const [name, req] of bad) {
      it(name, async () => {
        const spy = vi.spyOn(globalThis, "fetch");
        const res = await call(req, makeEnv().env);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "invalid_question" });
        expect(spy).not.toHaveBeenCalled();
      });
    }

    it("question of exactly 1000 chars after trim is accepted", async () => {
      const res = await call(ask({ question: `  ${"a".repeat(1000)}  ` }), makeEnv().env);
      expect(res.status).toBe(200);
      await res.text();
    });
  });

  describe("staging-only eval switches", () => {
    it("staging honours rerank:false for one request", async () => {
      await seed([{ id: "c0", text: "passage 0" }]);
      const aiModels: string[] = [];
      const base = makeEnv({ vectors: [{ id: "c0", score: 1 }] }).env;
      const e = {
        ...base,
        RERANK: "on",
        AI: {
          async run(model: string) {
            aiModels.push(model);
            return { data: [[1, 0, 0]] };
          },
        },
      } as unknown as Env;
      vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("ok [1]"), DONE]));
      const evs = await events(await call(ask({ question: "q", rerank: false }), e));
      expect(evs.at(-1)?.event).toBe("done");
      expect(aiModels).toEqual(["@cf/qwen/qwen3-embedding-0.6b"]);
    });

    it("staging providers:fallback_only skips Gemini on public corpus", async () => {
      await env.DB.prepare("INSERT OR IGNORE INTO documents VALUES ('docpub', 'public', 't', 's', 'CC-BY-4.0', 1, '2026-12-02')").run();
      await env.DB.prepare("INSERT INTO chunks VALUES ('pub0', 'docpub', 'public', 0, 1, 1, 'public text')").run();
      const base = makeEnv({}, { GEMINI_API_KEY: "g-key" }).env;
      const e = {
        ...base,
        VEC: {
          query: async () => ({
            matches: [{ id: "pub0", score: 1, metadata: { doc_id: "docpub", page_start: 1, page_end: 1, text: "public text", open_license: true } }],
          }),
        },
      } as unknown as Env;
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(llmBody([delta("ok [1]"), DONE]));
      const evs = await events(await call(ask({ question: "q", corpus: "public", providers: "fallback_only" }), e));
      const sentModel = (JSON.parse(String(spy.mock.calls[0][1]?.body)) as { model: string }).model;
      expect(sentModel).toBe("test-model");
      expect((evs.at(-1)?.data as { model?: string }).model).toBe("test-model");
    });

    it("production rejects rerank and providers with 400", async () => {
      const { env: e } = makeEnv({}, { ENVIRONMENT: "production", SESSION_SECRET: "prod-secret" });
      const cookie = (await createSignedCookieHeader("11111111-1111-4111-8111-111111111111", "prod-secret", true)).split(";")[0];
      expect((await call(ask({ question: "q", rerank: false }, { headers: { cookie } }), e)).status).toBe(400);
      expect((await call(ask({ question: "q", providers: "fallback_only" }, { headers: { cookie } }), e)).status).toBe(400);
    });

    it("done carries model and version on staging only", async () => {
      const { env: stagingEnv } = await fivePassages({}, { CF_VERSION_METADATA: { id: "ver-123" } });
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => llmBody([delta("ok [1]"), DONE]));
      const stagingEvs = await events(await call(ask({ question: "q" }), stagingEnv));
      expect(stagingEvs.at(-1)?.data).toEqual({
        abstained: false,
        cited: [1],
        answer: "ok [1]",
        model: "test-model",
        version: "ver-123",
      });

      const { env: prodEnv } = makeEnv(
        { vectors: [{ id: "c0", score: 1 }] },
        { ENVIRONMENT: "production", SESSION_SECRET: "prod-secret", CF_VERSION_METADATA: { id: "ver-123" } },
      );
      const cookie = (await createSignedCookieHeader("11111111-1111-4111-8111-111111111111", "prod-secret", true)).split(";")[0];
      const prodEvs = await events(await call(ask({ question: "q" }, { headers: { cookie } }), prodEnv));
      const prodDone = prodEvs.at(-1)?.data as Record<string, unknown>;
      expect(prodDone).toEqual({ abstained: false, cited: [1], answer: "ok [1]" });
      expect("model" in prodDone).toBe(false);
      expect("version" in prodDone).toBe(false);
    });
  });
});
