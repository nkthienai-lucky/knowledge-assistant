import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { retrieve } from "../src/retrieval";

type Match = { id: string; score: number };

interface Fakes {
  /** namespace -> vector matches returned by VEC.query */
  vectors?: Record<string, Match[]>;
  /** text -> rerank score (default 0) */
  rerank?: (text: string) => number;
}

interface Recorder {
  env: Env;
  sql: string[];
  vecCalls: { topK: number; namespace: string }[];
  rerankContexts: string[][];
  aiCalls: string[];
}

function makeEnv(fakes: Fakes = {}): Recorder {
  const rec: Recorder = { env: undefined as unknown as Env, sql: [], vecCalls: [], rerankContexts: [], aiCalls: [] };
  const AI = {
    async run(model: string, input: { text?: string[]; query?: string; contexts?: { text: string }[] }) {
      rec.aiCalls.push(model);
      if (model === "@cf/qwen/qwen3-embedding-0.6b") return { data: [[1, 0, 0]] };
      if (model === "@cf/baai/bge-reranker-base") {
        const contexts = input.contexts ?? [];
        rec.rerankContexts.push(contexts.map((c) => c.text));
        const score = fakes.rerank ?? (() => 0);
        // Return in reverse order to prove the code does not rely on response order.
        return { response: contexts.map((c, id) => ({ id, score: score(c.text) })).reverse() };
      }
      throw new Error(`unexpected model ${model}`);
    },
  };
  const VEC = {
    async query(_v: number[], opts: { topK: number; namespace: string }) {
      rec.vecCalls.push({ topK: opts.topK, namespace: opts.namespace });
      return { matches: fakes.vectors?.[opts.namespace] ?? [] };
    },
  };
  const DB = {
    prepare(sql: string) {
      rec.sql.push(sql);
      return env.DB.prepare(sql);
    },
  };
  rec.env = { ...env, AI, VEC, DB } as unknown as Env;
  return rec;
}

async function seed(rows: { id: string; ns: string; text: string; ord?: number; page?: number }[]) {
  const stmts: D1PreparedStatement[] = [];
  const docs = new Set<string>();
  for (const r of rows) {
    const doc = `doc-${r.ns}`;
    if (!docs.has(doc)) {
      docs.add(doc);
      stmts.push(
        env.DB.prepare("INSERT OR IGNORE INTO documents VALUES (?, ?, 't', 's', 'l', 1, '2026-12-02')").bind(doc, r.ns),
      );
    }
    const page = r.page ?? 1;
    stmts.push(
      env.DB.prepare("INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?, ?)").bind(r.id, doc, r.ns, r.ord ?? 0, page, page, r.text),
      env.DB.prepare("INSERT INTO chunks_fts(chunk_id, namespace, text) VALUES (?, ?, ?)").bind(r.id, r.ns, r.text),
    );
  }
  await env.DB.batch(stmts);
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM chunks_fts"),
    env.DB.prepare("DELETE FROM chunks"),
    env.DB.prepare("DELETE FROM documents"),
  ]);
});

describe("retrieve", () => {
  it("empty index returns []", async () => {
    const rec = makeEnv();
    expect(await retrieve(rec.env, "anything", { namespaces: ["a"], mode: "v2a" })).toEqual([]);
    expect(await retrieve(rec.env, "anything", { namespaces: ["a"], mode: "v2b" })).toEqual([]);
    // Nothing to rerank, so the reranker is never called.
    expect(rec.rerankContexts).toEqual([]);
  });

  it("returns [] for an empty namespace list without calling anything", async () => {
    const rec = makeEnv();
    expect(await retrieve(rec.env, "q", { namespaces: [], mode: "v2a" })).toEqual([]);
    expect(rec.aiCalls).toEqual([]);
  });

  it("returns at most finalK passages sorted by rerank score", async () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, ns: "a", text: `text ${i}`, ord: i }));
    await seed(rows);
    const rec = makeEnv({
      vectors: { a: rows.map((r, i) => ({ id: r.id, score: 0.9 - i * 0.01 })) },
      rerank: (t) => Number(t.split(" ")[1]) / 10, // text 7 scores highest
    });
    const out = await retrieve(rec.env, "q", { namespaces: ["a"], mode: "v2a", finalK: 3 });
    expect(out.map((p) => p.chunkId)).toEqual(["c7", "c6", "c5"]);
    expect(out.map((p) => p.score)).toEqual([0.7, 0.6, 0.5]);
    expect(out[0]).toEqual({ chunkId: "c7", docId: "doc-a", pageStart: 1, pageEnd: 1, text: "text 7", score: 0.7 });
  });

  it("defaults to candidateK 20 and finalK 5", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, ns: "a", text: `t${i}`, ord: i }));
    await seed(rows);
    const rec = makeEnv({ vectors: { a: rows.map((r) => ({ id: r.id, score: 0.5 })) } });
    const out = await retrieve(rec.env, "q", { namespaces: ["a"], mode: "v2a" });
    expect(rec.vecCalls).toEqual([{ topK: 20, namespace: "a" }]);
    expect(out).toHaveLength(5);
  });

  it("merges namespaces by vector score and cuts to candidateK before reranking", async () => {
    await seed([
      { id: "a1", ns: "a", text: "A1" },
      { id: "a2", ns: "a", text: "A2" },
      { id: "b1", ns: "b", text: "B1" },
      { id: "b2", ns: "b", text: "B2" },
    ]);
    const rec = makeEnv({
      vectors: {
        a: [{ id: "a1", score: 0.9 }, { id: "a2", score: 0.5 }],
        b: [{ id: "b1", score: 0.8 }, { id: "b2", score: 0.4 }],
      },
    });
    await retrieve(rec.env, "q", { namespaces: ["a", "b"], mode: "v2a", candidateK: 3 });
    expect(rec.vecCalls.map((c) => c.namespace).sort()).toEqual(["a", "b"]);
    expect(rec.rerankContexts).toEqual([["A1", "B1", "A2"]]);
  });

  it("never returns chunks outside the requested namespaces", async () => {
    await seed([
      { id: "a1", ns: "a", text: "alpha shared words" },
      { id: "b1", ns: "b", text: "beta shared words" },
    ]);
    // Vector index wrongly returns a chunk of ns b (e.g. stale or mis-tagged vector).
    const vectors = { a: [{ id: "a1", score: 0.9 }, { id: "b1", score: 0.8 }] };
    for (const mode of ["v2a", "v2b"] as const) {
      const rec = makeEnv({ vectors });
      const out = await retrieve(rec.env, "shared words", { namespaces: ["a"], mode });
      expect(out.map((p) => p.chunkId)).toEqual(["a1"]);
    }
  });

  it("drops vector ids that have no D1 row (orphans from a shorter re-ingest)", async () => {
    await seed([{ id: "a1", ns: "a", text: "alive" }]);
    const rec = makeEnv({ vectors: { a: [{ id: "ghost", score: 0.99 }, { id: "a1", score: 0.5 }] } });
    const out = await retrieve(rec.env, "q", { namespaces: ["a"], mode: "v2a" });
    expect(out.map((p) => p.chunkId)).toEqual(["a1"]);
    expect(rec.rerankContexts).toEqual([["alive"]]);
  });

  it("returns [] when every vector id is an orphan", async () => {
    const rec = makeEnv({ vectors: { a: [{ id: "ghost", score: 0.99 }] } });
    expect(await retrieve(rec.env, "q", { namespaces: ["a"], mode: "v2a" })).toEqual([]);
    expect(rec.rerankContexts).toEqual([]);
  });

  it("v2a does not touch chunks_fts", async () => {
    await seed([{ id: "a1", ns: "a", text: "alpha" }]);
    const rec = makeEnv({ vectors: { a: [{ id: "a1", score: 0.9 }] } });
    await retrieve(rec.env, "alpha", { namespaces: ["a"], mode: "v2a" });
    expect(rec.sql.length).toBeGreaterThan(0);
    expect(rec.sql.some((s) => s.includes("chunks_fts"))).toBe(false);
  });

  it("v2b finds lexical matches the vector search missed and fuses with rrf", async () => {
    await seed([
      { id: "v1", ns: "a", text: "semantic neighbour" },
      { id: "l1", ns: "a", text: "zebra crossing rules" },
    ]);
    const rec = makeEnv({ vectors: { a: [{ id: "v1", score: 0.9 }] } });
    await retrieve(rec.env, "zebra", { namespaces: ["a"], mode: "v2b" });
    expect(rec.sql.some((s) => s.includes("chunks_fts"))).toBe(true);
    expect(rec.rerankContexts[0].slice().sort()).toEqual(["semantic neighbour", "zebra crossing rules"]);
  });

  it("v2b with quotes and operators does not throw", async () => {
    await seed([{ id: "a1", ns: "a", text: "dont stop AND near" }]);
    const rec = makeEnv();
    for (const q of [`don't "x" AND NEAR( *`, `"`, `* OR`, `a:b -c ^d`, `)(`, "?!"]) {
      await expect(retrieve(rec.env, q, { namespaces: ["a"], mode: "v2b" })).resolves.toBeDefined();
    }
  });

  it("NFD query finds NFC-stored Vietnamese text via FTS", async () => {
    const stored = "Tiếng Việt rất đẹp".normalize("NFC");
    await seed([{ id: "vi1", ns: "a", text: stored }]);
    const rec = makeEnv(); // vector search returns nothing: only FTS can find it
    const query = "Việt".normalize("NFD");
    expect(query).not.toBe(query.normalize("NFC"));
    const out = await retrieve(rec.env, query, { namespaces: ["a"], mode: "v2b" });
    expect(out.map((p) => p.chunkId)).toEqual(["vi1"]);
  });

  it("fts respects the namespace filter and candidateK", async () => {
    await seed([
      { id: "a1", ns: "a", text: "common term" },
      { id: "a2", ns: "a", text: "common term again" },
      { id: "b1", ns: "b", text: "common term" },
    ]);
    const rec = makeEnv();
    const out = await retrieve(rec.env, "common", { namespaces: ["a"], mode: "v2b", candidateK: 1 });
    expect(out).toHaveLength(1);
    expect(out[0].chunkId.startsWith("a")).toBe(true);
  });

  it("rejects more than 10 namespaces", async () => {
    const rec = makeEnv();
    const namespaces = Array.from({ length: 11 }, (_, i) => `n${i}`);
    await expect(retrieve(rec.env, "q", { namespaces, mode: "v2a" })).rejects.toThrow(/namespaces/);
  });

  it("ignores rerank entries with an out-of-range index", async () => {
    await seed([{ id: "a1", ns: "a", text: "one" }]);
    const rec = makeEnv({ vectors: { a: [{ id: "a1", score: 0.9 }] } });
    (rec.env.AI as unknown as { run: unknown }).run = async (model: string) =>
      model.includes("embedding")
        ? { data: [[1, 0, 0]] }
        : { response: [{ id: 5, score: 9 }, { id: 0, score: 0.3 }] };
    const out = await retrieve(rec.env, "q", { namespaces: ["a"], mode: "v2a" });
    expect(out.map((p) => p.chunkId)).toEqual(["a1"]);
    expect(out[0].score).toBe(0.3);
  });

  it("uses each rerank index at most once (duplicate ids are ignored)", async () => {
    await seed([
      { id: "a1", ns: "a", text: "one" },
      { id: "a2", ns: "a", text: "two" },
    ]);
    const rec = makeEnv({ vectors: { a: [{ id: "a1", score: 0.9 }, { id: "a2", score: 0.8 }] } });
    (rec.env.AI as unknown as { run: unknown }).run = async (model: string) =>
      model.includes("embedding")
        ? { data: [[1, 0, 0]] }
        : { response: [{ id: 0, score: 0.9 }, { id: 0, score: 0.8 }, { id: 1, score: 0.5 }, { id: 0, score: 0.1 }] };
    const out = await retrieve(rec.env, "q", { namespaces: ["a"], mode: "v2a" });
    expect(out.map((p) => [p.chunkId, p.score])).toEqual([
      ["a1", 0.9],
      ["a2", 0.5],
    ]);
  });
});
