import type { Env } from "./env";
import type { LlmConfig } from "./llm";

/** LLM idle / first-byte timeout for /api/ask and the whole-request timeout for /api/diag/llm. */
export const LLM_TIMEOUT_MS = 30_000;

/**
 * Builds the LLM config from the secrets at request time. Returns null when any of
 * LLM_BASE_URL, LLM_MODEL or LLM_API_KEY is missing or blank; callers report only
 * `llm_not_configured`, never which value is missing.
 */
export function llmConfig(env: Env, timeoutMs = LLM_TIMEOUT_MS): LlmConfig | null {
  const baseUrl = env.LLM_BASE_URL?.trim() ?? "";
  const model = env.LLM_MODEL?.trim() ?? "";
  const apiKey = env.LLM_API_KEY?.trim() ?? "";
  if (baseUrl === "" || model === "" || apiKey === "") return null;
  return { baseUrl, model, apiKey, timeoutMs };
}
