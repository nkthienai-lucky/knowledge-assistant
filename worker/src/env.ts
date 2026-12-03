export interface Env {
  AI: Ai;
  VEC: VectorizeIndex;
  DB: D1Database;
  CF_VERSION_METADATA?: { id: string; tag?: string };
  ASSETS?: Fetcher;
  VISION?: Fetcher;
  // Secrets (wrangler secret put / .dev.vars); never in wrangler.jsonc.
  STAGING_TOKEN?: string;
  SESSION_SECRET?: string;
  LLM_BASE_URL: string;
  LLM_API_KEY: string;
  LLM_MODEL: string;
  VISION_INTERNAL_TOKEN?: string;
  TURNSTILE_SECRET_KEY?: string;
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  LANGFUSE_BASE_URL?: string;
  // Plain vars.
  RETRIEVAL_MODE: "v2a" | "v2b";
  ABSTAIN_MIN_SCORE: string;
  /** "off" skips the reranker (saves about 2 ms CPU and the rerank neurons); anything else keeps it. */
  RERANK?: string;
  /** Secret. With it, Gemini is tried first for the corpora in GEMINI_CORPORA. */
  GEMINI_API_KEY?: string;
  /** Comma-separated, tried in order (default: the two Flash-Lite models). */
  GEMINI_MODELS?: string;
  /** Comma-separated corpora allowed to reach Gemini (default "public"; empty disables it). */
  GEMINI_CORPORA?: string;
  /** Comma-separated corpora this environment may search (default "public"). */
  ALLOWED_CORPORA?: string;
  /** Corpus used when the request names none (default: the first allowed one). */
  DEFAULT_CORPUS?: string;
  /** Public Turnstile site key exposed via /api/session config if set. */
  TURNSTILE_SITE_KEY?: string;
  /** /api/ask and /api/chat quotas (positive integers; defaults 6 per minute and 50 per day per IP, 800 per day in total). */
  ASK_PER_MINUTE?: string;
  ASK_PER_IP_DAY?: string;
  ASK_PER_DAY?: string;
  ENVIRONMENT: "staging" | "production";
}
