import { validateCitations } from "./citations";
import type { Env } from "./env";
import { json } from "./http";
import { LlmError } from "./llm";
import { llmChain, streamChain, type ProviderPolicy } from "./llm-chain";
import { ABSTAIN, buildMessages } from "./prompt";
import { checkQuota } from "./quota";
import { retrieve, type Passage } from "./retrieval";
import { sseResponse, type SseSink } from "./sse";

export const MAX_BODY_BYTES = 8192;
export const MAX_QUESTION_CHARS = 1000;
export const EXCERPT_CHARS = 300;
/** Vectorize namespaces a question may search: "corpus" (evaluation book), "public" (open licence). */
export const CORPORA = ["corpus", "public"];

type Mode = "v2a" | "v2b";
type AskRequest = {
  question: string;
  mode: Mode;
  corpus: string;
  rerank?: boolean;
  providers?: ProviderPolicy;
};

export type Source = { n: number; chunkId: string; docId: string; pageStart: number; pageEnd: number; excerpt: string };
export type Done = {
  abstained: boolean;
  cited: number[];
  answer: string;
  truncated?: true;
  model?: string;
  version?: string;
};

/** Corpora this environment serves (ALLOWED_CORPORA); only the open one unless configured. */
function allowedCorpora(env: Env): string[] {
  const names = (env.ALLOWED_CORPORA ?? "public").split(",").map((s) => s.trim());
  return names.filter((n) => CORPORA.includes(n));
}

const invalid = () => json({ error: "invalid_question" }, 400);

/** Reads at most `max` bytes of the body; null when the body is larger. */
async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** Validates the body in the order: size, JSON, question, mode, corpus. Returns a 400 Response on failure. */
async function parseBody(req: Request, env: Env): Promise<AskRequest | Response> {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY_BYTES)) return invalid();
  const bytes = await readCapped(req, MAX_BODY_BYTES);
  if (bytes === null) return invalid();

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return invalid();
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return invalid();
  const { question, mode, corpus, rerank, providers } = body as {
    question?: unknown;
    mode?: unknown;
    corpus?: unknown;
    rerank?: unknown;
    providers?: unknown;
  };

  if (typeof question !== "string") return invalid();
  const q = question.trim();
  const chars = [...q].length; // code points, so one emoji is one character
  if (chars === 0 || chars > MAX_QUESTION_CHARS) return invalid();

  if (mode !== undefined && mode !== "v2a" && mode !== "v2b") return invalid();
  if (rerank !== undefined || providers !== undefined) {
    if (env.ENVIRONMENT !== "staging") return invalid();
    if (rerank !== undefined && typeof rerank !== "boolean") return invalid();
    if (providers !== undefined && providers !== "default" && providers !== "fallback_only") return invalid();
  }
  const allowed = allowedCorpora(env);
  const wanted = corpus === undefined ? env.DEFAULT_CORPUS || allowed[0] : corpus;
  if (typeof wanted !== "string" || !allowed.includes(wanted)) return invalid();
  return {
    question: q,
    mode: (mode as Mode | undefined) ?? env.RETRIEVAL_MODE,
    corpus: wanted,
    rerank: rerank as boolean | undefined,
    providers: providers as ProviderPolicy | undefined,
  };
}

/** First EXCERPT_CHARS UTF-16 units, without leaving half of a surrogate pair at the end. */
export function excerpt(text: string): string {
  let s = text.slice(0, EXCERPT_CHARS);
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
  return s;
}

function sources(passages: Passage[]): Source[] {
  return passages.map((p, i) => ({
    n: i + 1,
    chunkId: p.chunkId,
    docId: p.docId,
    pageStart: p.pageStart,
    pageEnd: p.pageEnd,
    excerpt: excerpt(p.text),
  }));
}

function minScore(env: Env): number {
  const raw = env.ABSTAIN_MIN_SCORE;
  return typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
}

/** Error events carry a code only; the log line carries the same code and nothing else. */
function fail(sink: SseSink, code: string): void {
  console.error(JSON.stringify({ route: "/api/ask", code }));
  sink.send("error", { code });
}

async function answer(env: Env, { question, mode, corpus, rerank, providers }: AskRequest, sink: SseSink): Promise<void> {
  const phases: Record<string, number> = {};
  let outcome = "error";
  let passageCount = 0;
  let model: string | undefined;
  const requestStarted = performance.now();
  try {
    // Before retrieval, assume the best case; the real chain depends on the passages' licences.
    if (llmChain(env, corpus, true, providers).length === 0) return fail(sink, "llm_not_configured");
    const threshold = minScore(env);
    if (!Number.isFinite(threshold)) return fail(sink, "internal"); // misconfigured var: fail closed

    let passages: Passage[];
    const retrieveStarted = performance.now();
    try {
      passages = await retrieve(env, question, {
        namespaces: [corpus],
        mode,
        rerank: rerank ?? env.RERANK !== "off",
      });
      phases.retrieveMs = Math.round(performance.now() - retrieveStarted);
    } catch {
      phases.retrieveMs = Math.round(performance.now() - retrieveStarted);
      return fail(sink, "retrieval_failed");
    }
    passageCount = passages.length;
    if (sink.signal.aborted) return;

    const top = passages.reduce((m, p) => Math.max(m, p.score), Number.NEGATIVE_INFINITY);
    if (passages.length === 0 || top < threshold) {
      sink.send("sources", []);
      const done: Done = { abstained: true, cited: [], answer: ABSTAIN };
      if (env.ENVIRONMENT === "staging" && env.CF_VERSION_METADATA?.id) {
        done.version = env.CF_VERSION_METADATA.id;
      }
      sink.send("done", done);
      outcome = "abstained";
      return;
    }

    const chain = llmChain(env, corpus, passages.every((p) => p.open === true), providers);
    if (chain.length === 0) return fail(sink, "llm_not_configured");
    sink.send("sources", sources(passages));
    let text = "";
    let truncated = false;
    const llmStarted = performance.now();
    try {
      const onFinish = (reason: string) => {
        if (reason === "length") truncated = true;
      };
      const onProvider = (m: string) => {
        model = m;
      };
      for await (const t of streamChain(chain, buildMessages(question, passages), sink.signal, onFinish, onProvider)) {
        text += t;
        sink.send("token", { t });
      }
      phases.llmStreamMs = Math.round(performance.now() - llmStarted);
    } catch (e) {
      phases.llmStreamMs = Math.round(performance.now() - llmStarted);
      if (sink.signal.aborted) return; // client went away: nobody to tell
      return fail(sink, e instanceof LlmError ? e.code : "internal");
    }

    const finalizeStarted = performance.now();
    const check = validateCitations(text, passages.length);
    const done: Done = { abstained: check.abstained, cited: check.cited, answer: check.abstained ? ABSTAIN : text };
    if (truncated) done.truncated = true;
    if (env.ENVIRONMENT === "staging") {
      if (model) done.model = model;
      if (env.CF_VERSION_METADATA?.id) done.version = env.CF_VERSION_METADATA.id;
    }
    sink.send("done", done);
    phases.finalizeMs = Math.round(performance.now() - finalizeStarted);
    outcome = check.abstained ? "abstained" : "done";
  } finally {
    if (!sink.signal.aborted) {
      console.info(JSON.stringify({
        route: "/api/ask",
        mode,
        corpus,
        model,
        phases,
        totalMs: Math.round(performance.now() - requestStarted),
        passageCount,
        outcome,
      }));
    }
  }
}

/** Counts the question against the quotas before any AI work; fails closed. */
async function refuseOverQuota(env: Env, req: Request): Promise<Response | null> {
  let result;
  try {
    result = await checkQuota(env, req);
  } catch {
    console.error(JSON.stringify({ route: "/api/ask", code: "quota_unavailable" }));
    return json({ error: "quota_unavailable" }, 503);
  }
  if (result === "ok") return null;
  const res = json({ error: result }, 429);
  res.headers.set("retry-after", result === "rate_limited" ? "60" : "3600");
  return res;
}

/**
 * POST /api/ask. Invalid bodies get 400 JSON; everything after validation is reported in
 * the SSE stream (`sources`, `token`*, `ping`*, then `done` or `error`).
 */
export async function handleAsk(req: Request, env: Env): Promise<Response> {
  const parsed = await parseBody(req, env);
  if (parsed instanceof Response) return parsed;
  const refused = await refuseOverQuota(env, req);
  if (refused) return refused;
  return sseResponse(async (sink) => {
    try {
      await answer(env, parsed, sink);
    } catch {
      fail(sink, "internal");
    }
  });
}
