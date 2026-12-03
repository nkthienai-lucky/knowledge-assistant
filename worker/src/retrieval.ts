import type { Env } from "./env";
import { ftsQuery } from "./fts";

export type Passage = {
  chunkId: string;
  docId: string;
  pageStart: number;
  pageEnd: number;
  text: string;
  /** Reranker score; higher is better. */
  score: number;
  /** True only when the vector metadata marks an approved open licence. */
  open?: boolean;
};

export type RetrieveOptions = {
  namespaces: string[];
  mode: "v2a" | "v2b";
  candidateK?: number;
  finalK?: number;
  /** Default true. false skips the reranker: candidates keep their vector/RRF order and `score` is 1/(rank+1). */
  rerank?: boolean;
};

const EMBED_MODEL = "@cf/qwen/qwen3-embedding-0.6b";
const RERANK_MODEL = "@cf/baai/bge-reranker-base";
// bge-reranker-base reads about 512 tokens (roughly 2000 characters), so the tail of a longer chunk
// is ignored anyway; sending only the head saves Worker CPU and Workers AI neurons (free quota).
export const RERANK_MAX_CHARS = 1500;
const DEFAULT_CANDIDATE_K = 20;
const DEFAULT_FINAL_K = 5;
const MAX_NAMESPACES = 10;
// D1 allows 100 bind parameters per statement: ids (<= candidateK) plus namespaces.
const MAX_CANDIDATE_K = 50;

// Narrow view of the AI binding; the response shapes were verified in the 2026-12-02 spike.
type AiRunner = { run(model: string, input: unknown): Promise<unknown> };

type ChunkRow = { id: string; doc_id: string; page_start: number; page_end: number; text: string; open?: boolean };

/** Reciprocal rank fusion. Ties keep first-seen order. */
export function rrf(lists: string[][], k = 60): string[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    for (let rank = 0; rank < list.length; rank += 1) {
      const id = list[rank];
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
    }
  }
  // Map iteration is insertion order and Array.sort is stable.
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

/** Head of the chunk for the reranker, without a split surrogate pair at the cut. */
export function rerankText(text: string): string {
  let s = text.slice(0, RERANK_MAX_CHARS);
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
  return s;
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

async function embed(env: Env, query: string): Promise<number[]> {
  const out = (await (env.AI as unknown as AiRunner).run(EMBED_MODEL, { text: [query] })) as {
    data?: number[][];
  };
  const vector = out.data?.[0];
  if (!Array.isArray(vector)) throw new Error("embedding response has no vector");
  return vector;
}

/** A chunk row rebuilt from Vectorize metadata (written by ka-ingest), or null when incomplete. */
function rowFromMetadata(id: string, md: Record<string, unknown> | undefined): ChunkRow | null {
  if (!md) return null;
  const { doc_id, page_start, page_end, text } = md;
  if (typeof doc_id !== "string" || typeof text !== "string" || text === "") return null;
  if (typeof page_start !== "number" || typeof page_end !== "number") return null;
  return { id, doc_id, page_start, page_end, text, open: md.open_license === true };
}

async function vectorCandidates(
  env: Env,
  query: string,
  namespaces: string[],
  k: number,
  inline: Map<string, ChunkRow>,
): Promise<string[]> {
  const vector = await embed(env, query);
  // returnMetadata "all" lets the chunk text come back with the match, which saves the D1 lookup.
  const results = await Promise.all(
    namespaces.map((namespace) => env.VEC.query(vector, { topK: k, namespace, returnMetadata: "all" })),
  );
  const matches: { id: string; score: number }[] = [];
  for (const r of results) {
    for (const m of r.matches) {
      matches.push({ id: m.id, score: m.score });
      const row = rowFromMetadata(m.id, m.metadata as Record<string, unknown> | undefined);
      if (row) inline.set(m.id, row);
    }
  }
  matches.sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const m of matches) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      ids.push(m.id);
    }
  }
  return ids; // caller cuts to k after any fusion
}

async function ftsCandidates(env: Env, query: string, namespaces: string[], k: number): Promise<string[]> {
  const match = ftsQuery(query);
  if (!match) return [];
  const sql =
    `SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? AND namespace IN (${placeholders(namespaces.length)}) ` +
    "ORDER BY bm25(chunks_fts) LIMIT ?";
  const { results } = await env.DB.prepare(sql)
    .bind(match, ...namespaces, k)
    .all<{ chunk_id: string }>();
  return results.map((r) => r.chunk_id);
}

export async function retrieve(env: Env, query: string, opts: RetrieveOptions): Promise<Passage[]> {
  const { namespaces, mode } = opts;
  const candidateK = opts.candidateK ?? DEFAULT_CANDIDATE_K;
  const finalK = opts.finalK ?? DEFAULT_FINAL_K;
  if (namespaces.length > MAX_NAMESPACES) throw new Error(`too many namespaces (max ${MAX_NAMESPACES})`);
  if (!Number.isInteger(candidateK) || candidateK < 1 || candidateK > MAX_CANDIDATE_K) {
    throw new Error(`candidateK must be an integer in 1..${MAX_CANDIDATE_K}`);
  }
  if (!Number.isInteger(finalK) || finalK < 1) throw new Error("finalK must be a positive integer");
  if (namespaces.length === 0) return [];

  let ids: string[];
  const inline = new Map<string, ChunkRow>(); // rows already carried by the vector matches
  if (mode === "v2b") {
    const [vec, lex] = await Promise.all([
      vectorCandidates(env, query, namespaces, candidateK, inline),
      ftsCandidates(env, query, namespaces, candidateK),
    ]);
    // Cut each list to candidateK first so one list cannot crowd out the other.
    ids = rrf([vec.slice(0, candidateK), lex]).slice(0, candidateK);
  } else {
    ids = (await vectorCandidates(env, query, namespaces, candidateK, inline)).slice(0, candidateK);
    // Vectorize mutations are eventually consistent (~10-60s). When querying a freshly
    // uploaded session namespace returns nothing from Vectorize, fall back to D1 FTS5 / rows.
    const sessNamespaces = namespaces.filter((ns) => ns.startsWith("sess:"));
    if (ids.length === 0 && sessNamespaces.length > 0) {
      const lex = await ftsCandidates(env, query, sessNamespaces, candidateK);
      if (lex.length > 0) {
        ids = lex.slice(0, candidateK);
      } else {
        const { results } = await env.DB.prepare(
          `SELECT id FROM chunks WHERE namespace IN (${placeholders(sessNamespaces.length)}) ORDER BY ordinal ASC LIMIT ?`,
        )
          .bind(...sessNamespaces, finalK)
          .all<{ id: string }>();
        ids = results.map((r) => r.id);
      }
    }
  }
  if (ids.length === 0) return [];

  // Ids whose metadata carried the text need no lookup (the vector query was already limited to
  // the requested namespaces). The rest (older vectors without text, FTS-only hits) come from D1,
  // where the namespace filter is enforced and ids with no row (orphan vectors) are dropped.
  const missing = ids.filter((id) => !inline.has(id));
  const byId = new Map<string, ChunkRow>(inline);
  if (missing.length > 0) {
    const { results } = await env.DB.prepare(
      `SELECT id, doc_id, page_start, page_end, text FROM chunks WHERE id IN (${placeholders(missing.length)}) ` +
        `AND namespace IN (${placeholders(namespaces.length)})`,
    )
      .bind(...missing, ...namespaces)
      .all<ChunkRow>();
    for (const r of results) byId.set(r.id, r);
  }
  const rows: ChunkRow[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row) rows.push(row);
  }
  if (rows.length === 0) return [];

  if (opts.rerank === false) {
    return rows.slice(0, finalK).map((r, i) => ({
      chunkId: r.id,
      docId: r.doc_id,
      pageStart: r.page_start,
      pageEnd: r.page_end,
      text: r.text,
      score: 1 / (i + 1),
      open: r.open === true,
    }));
  }

  const ranked = (await (env.AI as unknown as AiRunner).run(RERANK_MODEL, {
    query,
    contexts: rows.map((r) => ({ text: rerankText(r.text) })),
  })) as { response?: { id: number; score: number }[] };

  const passages: Passage[] = [];
  const used = new Set<number>(); // a context index is used at most once (first entry wins)
  for (const entry of ranked.response ?? []) {
    const row = rows[entry.id];
    if (!row || typeof entry.score !== "number" || used.has(entry.id)) continue;
    used.add(entry.id);
    passages.push({
      chunkId: row.id,
      docId: row.doc_id,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      text: row.text,
      score: entry.score,
      open: row.open === true,
    });
  }
  passages.sort((a, b) => b.score - a.score);
  return passages.slice(0, finalK);
}
