export interface Env {
  AI: Ai;
  VEC: VectorizeIndex;
  DB: D1Database;
  // Secrets (wrangler secret put / .dev.vars); never in wrangler.jsonc.
  STAGING_TOKEN: string;
  LLM_BASE_URL: string;
  LLM_API_KEY: string;
  LLM_MODEL: string;
  // Plain vars.
  RETRIEVAL_MODE: "v2a" | "v2b";
  ABSTAIN_MIN_SCORE: string;
  /** "off" skips the reranker (saves about 2 ms CPU and the rerank neurons); anything else keeps it. */
  RERANK?: string;
  /** /api/ask quotas (positive integers; defaults 6 per minute and 50 per day per IP, 800 per day in total). */
  ASK_PER_MINUTE?: string;
  ASK_PER_IP_DAY?: string;
  ASK_PER_DAY?: string;
  ENVIRONMENT: "staging" | "production";
}
