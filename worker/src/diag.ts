import type { Env } from "./env";
import { json } from "./http";
import { llmConfig } from "./llm-config";

export type LlmDiag = { reachable: boolean; toolCallOk: boolean; latencyMs: number; error?: string };

const TOOL_NAME = "get_time";
const TOOLS = [
  {
    type: "function",
    function: {
      name: TOOL_NAME,
      description: "Returns the current time.",
      parameters: { type: "object", properties: {} },
    },
  },
];
const MESSAGES = [{ role: "user", content: "What time is it now? Use the get_time tool to find out." }];

/**
 * One non-streaming chat completion with a single `get_time` tool. `reachable` is true when
 * any HTTP response came back; `toolCallOk` is true only when
 * choices[0].message.tool_calls[0].function.name === "get_time". `error` is a code
 * (`llm_not_configured`, `timeout`, `unreachable`, `http_<status>`, `invalid_response`);
 * the response body, URL and key are never returned or logged.
 */
export async function diagnoseLlm(env: Env): Promise<LlmDiag> {
  const cfg = llmConfig(env);
  if (!cfg) return { reachable: false, toolCallOk: false, latencyMs: 0, error: "llm_not_configured" };

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, cfg.timeoutMs);
  const aborted = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  aborted.catch(() => {});

  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;
  try {
    let res: Response;
    try {
      res = await Promise.race([
        globalThis.fetch(`${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${cfg.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: cfg.model, messages: MESSAGES, tools: TOOLS, stream: false, max_tokens: 64 }),
          signal: ctrl.signal,
          redirect: "error",
        }),
        aborted,
      ]);
    } catch {
      return { reachable: false, toolCallOk: false, latencyMs: elapsed(), error: timedOut ? "timeout" : "unreachable" };
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return { reachable: true, toolCallOk: false, latencyMs: elapsed(), error: `http_${res.status}` };
    }
    let body: unknown;
    try {
      body = await Promise.race([res.json(), aborted]);
    } catch {
      return { reachable: true, toolCallOk: false, latencyMs: elapsed(), error: timedOut ? "timeout" : "invalid_response" };
    }
    const name = (body as { choices?: { message?: { tool_calls?: { function?: { name?: unknown } }[] } }[] } | null)
      ?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name;
    return { reachable: true, toolCallOk: name === TOOL_NAME, latencyMs: elapsed() };
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

/** GET /api/diag/llm: staging only (404 elsewhere, same as an unknown route). */
export async function handleDiagLlm(env: Env): Promise<Response> {
  if (env.ENVIRONMENT !== "staging") return json({ error: "not_found" }, 404);
  const result = await diagnoseLlm(env);
  if (result.error) console.error(JSON.stringify({ route: "/api/diag/llm", code: result.error }));
  return json(result);
}
