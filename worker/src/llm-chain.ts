import type { Env } from "./env";
import { chatWithTools, LlmError, streamChat, type AgentMessage, type LlmConfig, type ToolCompletionResult, type ToolDefinition } from "./llm";
import { llmConfig } from "./llm-config";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const DEFAULT_GEMINI_MODELS = "gemini-3.5-flash-lite,gemini-3.1-flash-lite";
const DEFAULT_GEMINI_CORPORA = "public";
/** Shorter than the general LLM timeout: there is another provider to try. */
export const GEMINI_TIMEOUT_MS = 10_000;

const list = (raw: string) => raw.split(",").map((s) => s.trim()).filter((s) => s !== "");

/**
 * Providers to try in order. Gemini (Free tier) is used only for a corpus named in
 * GEMINI_CORPORA, because its terms allow unpaid input to be used and reviewed by Google:
 * only openly licensed text may go there: `openText` must also be true, which the caller
 * sets only when every passage is marked as openly licensed. LLM_* comes last.
 */
export type ProviderPolicy = "default" | "fallback_only";

export function llmChain(
  env: Env,
  corpus: string,
  openText: boolean,
  providers: ProviderPolicy = "default",
): LlmConfig[] {
  const chain: LlmConfig[] = [];
  const key = env.GEMINI_API_KEY?.trim() ?? "";
  if (
    providers !== "fallback_only" &&
    openText &&
    key !== "" &&
    list(env.GEMINI_CORPORA ?? DEFAULT_GEMINI_CORPORA).includes(corpus)
  ) {
    for (const model of list(env.GEMINI_MODELS ?? DEFAULT_GEMINI_MODELS)) {
      chain.push({ baseUrl: GEMINI_BASE_URL, apiKey: key, model, timeoutMs: GEMINI_TIMEOUT_MS });
    }
  }
  const fallback = llmConfig(env);
  if (fallback) chain.push(fallback);
  return chain;
}

/**
 * Streams from the first provider that produces output. A provider that fails before its
 * first token (rate limit, 5xx, timeout, broken stream) is skipped; once a token has been
 * sent the answer cannot be restarted, so the error is thrown. A caller abort is rethrown.
 */
export async function* streamChain(
  chain: LlmConfig[],
  messages: readonly AgentMessage[],
  signal?: AbortSignal,
  onFinish?: (reason: string) => void,
  onProvider?: (model: string) => void,
): AsyncGenerator<string, void, undefined> {
  for (let i = 0; i < chain.length; i += 1) {
    let sent = false;
    onProvider?.(chain[i].model);
    try {
      for await (const t of streamChat(chain[i], messages, signal, onFinish)) {
        sent = true;
        yield t;
      }
      return;
    } catch (e) {
      if (sent || signal?.aborted || !(e instanceof LlmError) || i === chain.length - 1) throw e;
      console.warn(JSON.stringify({ route: "/api/ask", fallbackFrom: chain[i].model, code: e.code }));
    }
  }
}

export async function chatWithToolsChain(
  chain: LlmConfig[],
  messages: readonly AgentMessage[],
  tools: readonly ToolDefinition[],
  signal?: AbortSignal,
  onProvider?: (model: string) => void,
  onToken?: (t: string) => void,
): Promise<ToolCompletionResult> {
  for (let i = 0; i < chain.length; i += 1) {
    let sent = false;
    onProvider?.(chain[i].model);
    try {
      return await chatWithTools(
        chain[i],
        messages,
        tools,
        signal,
        onToken
          ? (t) => {
              sent = true;
              onToken(t);
            }
          : undefined,
      );
    } catch (e) {
      if (sent || signal?.aborted || !(e instanceof LlmError) || i === chain.length - 1) throw e;
      console.warn(JSON.stringify({ route: "/api/chat", fallbackFrom: chain[i].model, code: e.code }));
    }
  }
  throw new LlmError("stream_cut");
}
