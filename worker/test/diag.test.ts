import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";

// Captured before any test fakes timers: vi.waitFor would advance fake time while polling.
const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  for (let waited = 0; !cond(); waited += 5) {
    if (waited > ms) throw new Error("condition not met");
    await realSleep(5);
  }
}


const KEY = "test-llm-key";
const req = (headers: Record<string, string> = { authorization: "Bearer test-staging-token" }) =>
  new Request("https://ka.test/api/diag/llm", { headers });
const call = (e: Partial<Env> = {}, r = req()) => worker.fetch(r, { ...env, ...e } as Env);

const completion = (message: unknown) => Response.json({ choices: [{ message }] });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GET /api/diag/llm", () => {
  it("needs the staging token", async () => {
    const res = await call({}, req({}));
    expect(res.status).toBe(401);
  });

  it("diag route returns 404 when ENVIRONMENT=production", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const res = await call({ ENVIRONMENT: "production" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("reports toolCallOk=true when the model calls get_time, and sends one tool", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      completion({ role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "get_time", arguments: "{}" } }] }),
    );
    const res = await call();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ reachable: true, toolCallOk: true });
    expect(typeof body.latencyMs).toBe("number");
    expect(body.error).toBeUndefined();

    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://llm.invalid/v1/chat/completions");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    const sent = JSON.parse(init.body as string) as { model: string; stream?: boolean; tools: { function: { name: string } }[]; messages: unknown[] };
    expect(sent.model).toBe("test-model");
    expect(sent.stream).toBe(false);
    expect(sent.tools.map((t) => t.function.name)).toEqual(["get_time"]);
    expect(sent.messages).toHaveLength(1);
  });

  it("diag reports toolCallOk=false when model returns plain text", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(completion({ role: "assistant", content: "It is noon." }));
    const body = await (await call()).json();
    expect(body).toMatchObject({ reachable: true, toolCallOk: false });
    expect(JSON.stringify(body)).not.toContain("noon");
  });

  it("wrong tool name -> toolCallOk=false", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      completion({ tool_calls: [{ type: "function", function: { name: "get_weather", arguments: "{}" } }] }),
    );
    expect(await (await call()).json()).toMatchObject({ reachable: true, toolCallOk: false });
  });

  it("HTTP error -> reachable=true, error http_<status>, raw body never returned", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(`bad key ${KEY}`, { status: 401 }));
    const res = await call();
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ reachable: true, toolCallOk: false, error: "http_401" });
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("bad key");
  });

  it("non-JSON 200 body -> error invalid_response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<html>oops</html>", { status: 200 }));
    const text = await (await call()).text();
    expect(JSON.parse(text)).toMatchObject({ reachable: true, toolCallOk: false, error: "invalid_response" });
    expect(text).not.toContain("oops");
  });

  it("transport failure -> reachable=false, error unreachable, no details", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError(`connect failed ${KEY}`));
    const text = await (await call()).text();
    expect(JSON.parse(text)).toMatchObject({ reachable: false, toolCallOk: false, error: "unreachable" });
    expect(text).not.toContain(KEY);
  });

  it("no response within 30 s -> error timeout and the request is aborted", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_u, init) => {
      signal = (init as RequestInit).signal as AbortSignal;
      return new Promise<Response>(() => {});
    });
    const p = call();
    await until(() => signal !== undefined);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await p).json()).toMatchObject({ reachable: false, toolCallOk: false, error: "timeout" });
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("not configured -> error llm_not_configured without calling fetch", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const body = await (await call({ LLM_API_KEY: "" })).json();
    expect(body).toEqual({ reachable: false, toolCallOk: false, latencyMs: 0, error: "llm_not_configured" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("is GET only", async () => {
    const res = await worker.fetch(
      new Request("https://ka.test/api/diag/llm", { method: "POST", headers: { authorization: "Bearer test-staging-token" } }),
      env as Env,
    );
    expect(res.status).toBe(404);
  });
});
