import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmError, streamChat, type LlmConfig } from "../src/llm";

const KEY = "sk-super-secret-key-123";
const cfg: LlmConfig = { baseUrl: "https://llm.example/v1", apiKey: KEY, model: "m", timeoutMs: 200 };
const msgs = [{ role: "user" as const, content: "hi" }];
const enc = new TextEncoder();

const delta = (content: string | null | undefined) =>
  `data: ${JSON.stringify({ choices: [{ delta: content === undefined ? {} : { content } }] })}\n\n`;

/** Response whose body emits `chunks` (strings or byte arrays) with optional per-chunk delays, then closes (or stalls). */
function sse(chunks: (string | Uint8Array)[], opts: { delays?: number[]; stall?: boolean; status?: number } = {}) {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < chunks.length; i++) {
        const d = opts.delays?.[i] ?? 0;
        if (d) await new Promise((r) => setTimeout(r, d));
        const c = chunks[i];
        controller.enqueue(typeof c === "string" ? enc.encode(c) : c);
      }
      if (!opts.stall) controller.close();
    },
  });
  return new Response(body, { status: opts.status ?? 200, headers: { "content-type": "text/event-stream" } });
}

async function collect(it: AsyncIterable<string>) {
  const out: string[] = [];
  for await (const s of it) out.push(s);
  return out;
}

async function failure(p: Promise<unknown>): Promise<LlmError> {
  try {
    await p;
  } catch (e) {
    return e as LlmError;
  }
  throw new Error("expected rejection");
}

afterEach(() => vi.restoreAllMocks());

describe("streamChat", () => {
  it("POSTs the OpenAI chat request with stream and max_tokens", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([delta("a"), "data: [DONE]\n\n"]));
    await collect(streamChat({ ...cfg, baseUrl: "https://llm.example/v1/" }, msgs));
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://llm.example/v1/chat/completions");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ model: "m", messages: msgs, stream: true, max_tokens: 1024 });
  });

  it("yields deltas across split SSE frames", async () => {
    const full = delta("Xin ") + delta("chào") + "data: [DONE]\n\n";
    // split mid-JSON and mid-"data:" prefix, one byte at a time for the tail
    const parts = [full.slice(0, 20), full.slice(20, 75), ...full.slice(75).split("")];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(parts));
    expect(await collect(streamChat(cfg, msgs))).toEqual(["Xin ", "chào"]);
  });

  it("does not corrupt multi-byte characters split across chunks", async () => {
    const bytes = enc.encode(delta("Việt Nam ạ") + "data: [DONE]\n\n");
    const parts = Array.from(bytes, (b) => new Uint8Array([b]));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(parts));
    expect(await collect(streamChat(cfg, msgs))).toEqual(["Việt Nam ạ"]);
  });

  it("handles CRLF, lone CR, comments, empty deltas and a CR/LF split across chunks", async () => {
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      sse([
        crlf(": keepalive\n\n"),
        crlf(delta("a")),
        crlf(delta(undefined)),
        crlf(delta("")),
        crlf(delta(null)),
        crlf(": keepalive\n\n"),
        delta("b").replace(/\n\n$/, "\r"), // ends with lone CR ...
        "\r", // ... then a CR completes a bare-CR blank line
        crlf(delta("c")).slice(0, -1), // ends before final LF
        "\n",
        crlf("data: [DONE]\n\n"),
      ]),
    );
    expect(await collect(streamChat(cfg, msgs))).toEqual(["a", "b", "c"]);
  });

  it("ignores frames without choices (usage chunks) and non-data fields", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      sse([
        'event: message\nid: 1\ndata: {"choices":[],"usage":{"total_tokens":3}}\n\n',
        "data:" + JSON.stringify({ choices: [{ delta: { content: "z" } }] }) + "\n\n", // no space after colon
        "data: [DONE]\n\n",
      ]),
    );
    expect(await collect(streamChat(cfg, msgs))).toEqual(["z"]);
  });

  it("stops at [DONE] and ignores anything after it", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([delta("a"), "data: [DONE]\n\n", delta("late")]));
    expect(await collect(streamChat(cfg, msgs))).toEqual(["a"]);
  });

  it("accepts a final [DONE] with no trailing blank line", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([delta("a"), "data: [DONE]"]));
    expect(await collect(streamChat(cfg, msgs))).toEqual(["a"]);
  });

  it("[DONE] with surrounding whitespace still ends the stream", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([delta("a"), "data:  [DONE] \n\n", delta("late")]));
    expect(await collect(streamChat(cfg, msgs))).toEqual(["a"]);
  });

  it("a frame with error: null is not an error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      sse([`data: ${JSON.stringify({ error: null, choices: [{ delta: { content: "ok" } }] })}\n\n`, "data: [DONE]\n\n"]),
    );
    expect(await collect(streamChat(cfg, msgs))).toEqual(["ok"]);
  });

  it("refuses redirects (redirect: 'error'); a redirect failure maps to stream_cut", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("redirect not allowed"));
    const e = await failure(collect(streamChat(cfg, msgs)));
    expect((spy.mock.calls[0][1] as RequestInit).redirect).toBe("error");
    expect(e.code).toBe("stream_cut");
  });

  it("reports finish_reason to onFinish (length = truncated)", async () => {
    const reasons: string[] = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      sse([
        delta("a"),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    );
    expect(await collect(streamChat(cfg, msgs, undefined, (r) => reasons.push(r)))).toEqual(["a"]);
    expect(reasons).toEqual(["length"]);
  });

  it("does not call onFinish for null finish_reason", async () => {
    const reasons: string[] = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "a" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    );
    await collect(streamChat(cfg, msgs, undefined, (r) => reasons.push(r)));
    expect(reasons).toEqual(["stop"]);
  });

  it("503 -> LlmError http_503", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream says " + KEY, { status: 503 }));
    const e = await failure(collect(streamChat(cfg, msgs)));
    expect(e).toBeInstanceOf(LlmError);
    expect(e.code).toBe("http_503");
    expect(e.message).toBe("LLM request failed: http_503");
    expect(e.message).not.toContain("upstream");
  });

  it("body ends without [DONE] -> LlmError stream_cut (after yielding what arrived)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([delta("a"), delta("b")]));
    const seen: string[] = [];
    const e = await failure(
      (async () => {
        for await (const s of streamChat(cfg, msgs)) seen.push(s);
      })(),
    );
    expect(seen).toEqual(["a", "b"]);
    expect(e).toBeInstanceOf(LlmError);
    expect(e.code).toBe("stream_cut");
  });

  it("empty body -> stream_cut", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([]));
    expect((await failure(collect(streamChat(cfg, msgs)))).code).toBe("stream_cut");
  });

  it("malformed JSON frame -> stream_cut", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(["data: {not json\n\n", "data: [DONE]\n\n"]));
    expect((await failure(collect(streamChat(cfg, msgs)))).code).toBe("stream_cut");
  });

  it("in-band error frame -> stream_cut", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      sse([`data: ${JSON.stringify({ error: { message: "boom " + KEY } })}\n\n`]),
    );
    const e = await failure(collect(streamChat(cfg, msgs)));
    expect(e.code).toBe("stream_cut");
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain("boom");
  });

  it("no bytes before timeoutMs -> LlmError timeout (stalled body)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([], { stall: true }));
    const t0 = Date.now();
    const e = await failure(collect(streamChat({ ...cfg, timeoutMs: 50 }, msgs)));
    expect(e.code).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("no response at all before timeoutMs -> timeout, and the request is aborted", async () => {
    let seen: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_u, init) => {
      seen = (init as RequestInit).signal as AbortSignal;
      return new Promise<Response>(() => {}); // never settles, even on abort
    });
    const e = await failure(collect(streamChat({ ...cfg, timeoutMs: 50 }, msgs)));
    expect(e.code).toBe("timeout");
    expect(seen?.aborted).toBe(true);
  });

  it("headers plus first byte share one timeoutMs budget (slow headers then slow body -> timeout)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50)); // headers arrive after 50ms of a 80ms budget
      return sse([delta("a"), "data: [DONE]\n\n"], { delays: [60, 0] }); // first byte 60ms later
    });
    const e = await failure(collect(streamChat({ ...cfg, timeoutMs: 80 }, msgs)));
    expect(e.code).toBe("timeout");
  });

  it("idle gap between chunks longer than timeoutMs -> timeout", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse([delta("a"), delta("b")], { delays: [0, 300], stall: false }));
    const seen: string[] = [];
    const e = await failure(
      (async () => {
        for await (const s of streamChat({ ...cfg, timeoutMs: 60 }, msgs)) seen.push(s);
      })(),
    );
    expect(seen).toEqual(["a"]);
    expect(e.code).toBe("timeout");
  });

  it("total time may exceed timeoutMs while chunks keep arriving; slow consumer is not a timeout", async () => {
    const chunks = [delta("a"), delta("b"), delta("c"), delta("d"), "data: [DONE]\n\n"];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(chunks, { delays: [0, 30, 30, 30, 30] }));
    const out: string[] = [];
    for await (const s of streamChat({ ...cfg, timeoutMs: 80 }, msgs)) {
      out.push(s);
      await new Promise((r) => setTimeout(r, 100)); // consumer slower than timeoutMs
    }
    expect(out).toEqual(["a", "b", "c", "d"]);
  });

  it("clears every timer it starts, on success and on error", async () => {
    const started = new Set<unknown>();
    const cleared = new Set<unknown>();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const h = realSet(fn, ms);
      if (ms === 7777) started.add(h);
      return h;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(((h: never) => {
      cleared.add(h);
      realClear(h);
    }) as typeof clearTimeout);
    const c = { ...cfg, timeoutMs: 7777 };

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sse([delta("a"), delta("b"), "data: [DONE]\n\n"]));
    await collect(streamChat(c, msgs));
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("x", { status: 500 }));
    await failure(collect(streamChat(c, msgs)));
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sse([delta("a")]));
    await failure(collect(streamChat(c, msgs)));

    expect(started.size).toBeGreaterThanOrEqual(5);
    for (const h of started) expect(cleared.has(h)).toBe(true);
  });

  it("caller abort rethrows the abort (not an LlmError) and aborts the request", async () => {
    const ac = new AbortController();
    let seen: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      seen = (init as RequestInit).signal as AbortSignal;
      return sse([delta("a")], { stall: true });
    });
    const out: string[] = [];
    const e = await failure(
      (async () => {
        for await (const s of streamChat({ ...cfg, timeoutMs: 5000 }, msgs, ac.signal)) {
          out.push(s);
          ac.abort();
        }
      })(),
    );
    expect(out).toEqual(["a"]);
    expect(e).not.toBeInstanceOf(LlmError);
    expect(seen?.aborted).toBe(true);
  });

  it("already-aborted caller signal never calls fetch", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const ac = new AbortController();
    ac.abort();
    const e = await failure(collect(streamChat(cfg, msgs, ac.signal)));
    expect(e).not.toBeInstanceOf(LlmError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("consumer breaking early aborts the request", async () => {
    let seen: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      seen = (init as RequestInit).signal as AbortSignal;
      return sse([delta("a"), delta("b")], { stall: true });
    });
    for await (const s of streamChat({ ...cfg, timeoutMs: 5000 }, msgs)) {
      expect(s).toBe("a");
      break;
    }
    expect(seen?.aborted).toBe(true);
  });

  it("transport failure -> stream_cut without leaking the underlying message", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError(`connect failed Bearer ${KEY}`));
    const e = await failure(collect(streamChat(cfg, msgs)));
    expect(e.code).toBe("stream_cut");
    expect(e.message).not.toContain(KEY);
    expect(JSON.stringify(e)).not.toContain(KEY);
    expect(e.cause).toBeUndefined();
  });

  it("api key never appears in LlmError message", async () => {
    const errors: LlmError[] = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(KEY, { status: 401 }));
    errors.push(await failure(collect(streamChat(cfg, msgs))));
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sse([`data: ${KEY}\n\n`]));
    errors.push(await failure(collect(streamChat(cfg, msgs))));
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sse([], { stall: true }));
    errors.push(await failure(collect(streamChat({ ...cfg, timeoutMs: 20 }, msgs))));
    expect(errors.map((e) => e.code)).toEqual(["http_401", "stream_cut", "timeout"]);
    for (const e of errors) {
      expect(e.message).not.toContain(KEY);
      expect(String(e.stack)).not.toContain(KEY);
      expect(JSON.stringify(e)).not.toContain(KEY);
    }
  });
});
