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
  ENVIRONMENT: "staging" | "production";
}
