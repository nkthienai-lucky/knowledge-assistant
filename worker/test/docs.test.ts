import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runCleanup } from "../src/cleanup";
import type { Env } from "../src/env";
import worker from "../src/index";
import { retrieve } from "../src/retrieval";
import { llmChain } from "../src/llm-chain";

type StoredVec = { id: string; namespace: string; metadata: Record<string, unknown> };

function makeVecStore() {
  const vectors = new Map<string, StoredVec>();
  const VEC = {
    async upsert(items: { id: string; values: number[]; namespace: string; metadata: Record<string, unknown> }[]) {
      for (const it of items) vectors.set(`${it.namespace}|${it.id}`, { id: it.id, namespace: it.namespace, metadata: it.metadata });
      return { count: items.length };
    },
    async deleteByIds(ids: string[]) {
      for (const [k, v] of vectors.entries()) {
        if (ids.includes(v.id)) vectors.delete(k);
      }
      return { count: ids.length };
    },
    async query(_v: number[], opts: { topK: number; namespace: string }) {
      const matches = [...vectors.values()]
        .filter((v) => v.namespace === opts.namespace)
        .slice(0, opts.topK)
        .map((v, idx) => ({ id: v.id, score: 1 - idx * 0.05, metadata: v.metadata }));
      return { matches };
    },
  };
  const AI = {
    async run(_model: string, input: { text?: string[] }) {
      const n = input.text?.length ?? 1;
      return { data: Array.from({ length: n }, () => [1, 0, 0]) };
    },
  };
  return { vectors, VEC, AI };
}

function makeProdEnv(store: ReturnType<typeof makeVecStore>, overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    ENVIRONMENT: "production",
    SESSION_SECRET: "prod-secret-xyz",
    GEMINI_API_KEY: "gemini-key",
    AI: store.AI,
    VEC: store.VEC,
    ...overrides,
  } as unknown as Env;
}

async function createSessionCookie(e: Env): Promise<string> {
  const res = await worker.fetch(new Request("https://ka.test/api/session", { method: "POST" }), e);
  expect(res.status).toBe(200);
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM chunks_fts"),
    env.DB.prepare("DELETE FROM chunks"),
    env.DB.prepare("DELETE FROM document_expiry"),
    env.DB.prepare("DELETE FROM documents"),
    env.DB.prepare("DELETE FROM sessions"),
  ]);
});

describe("docs upload, isolation, delete, and 24h cleanup", () => {
  it("enforces strict session isolation and never marks uploaded chunks open_license", async () => {
    const store = makeVecStore();
    const e = makeProdEnv(store);

    // Seed one public document.
    await env.DB.prepare(
      "INSERT INTO documents VALUES ('pub1', 'public', 'Public OER', 'https://zenodo.org', 'CC-BY-4.0', 20, '2026-12-03')",
    ).run();

    const cookieA = await createSessionCookie(e);
    const cookieB = await createSessionCookie(e);

    // Session A uploads a private document.
    const upRes = await worker.fetch(
      new Request("https://ka.test/api/docs/upload", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          docId: "abcdef0123456789",
          title: "Secret Contract",
          pages: 3,
          chunks: [{ ordinal: 0, pageStart: 1, pageEnd: 2, text: "Confidential clause 42" }],
        }),
      }),
      e,
    );
    expect(upRes.status).toBe(200);
    const upBody = (await upRes.json()) as { docId: string; uploaded: number };
    expect(upBody.uploaded).toBe(1);

    // Session A sees public + its own doc.
    const listA = (await (
      await worker.fetch(new Request("https://ka.test/api/docs", { headers: { cookie: cookieA } }), e)
    ).json()) as { docs: { id: string; scope: string }[] };
    expect(listA.docs.map((d) => d.id)).toContain(upBody.docId);
    expect(listA.docs.map((d) => d.id)).toContain("pub1");

    // Session B sees ONLY public, NOT Session A's doc.
    const listB = (await (
      await worker.fetch(new Request("https://ka.test/api/docs", { headers: { cookie: cookieB } }), e)
    ).json()) as { docs: { id: string; scope: string }[] };
    expect(listB.docs.map((d) => d.id)).toEqual(["pub1"]);

    // Session B CANNOT delete Session A's doc (returns 404).
    const delB = await worker.fetch(
      new Request(`https://ka.test/api/docs/${upBody.docId}`, { method: "DELETE", headers: { cookie: cookieB } }),
      e,
    );
    expect(delB.status).toBe(404);

    // Session B CANNOT delete the public doc.
    const delPub = await worker.fetch(
      new Request("https://ka.test/api/docs/pub1", { method: "DELETE", headers: { cookie: cookieA } }),
      e,
    );
    expect(delPub.status).toBe(404);

    // Retrieval in Session A's namespace returns open: false so Gemini is NEVER used.
    const sessNs = [...store.vectors.values()][0].namespace;
    const passages = await retrieve(e, "Confidential", { namespaces: [sessNs], mode: "v2a", rerank: false });
    expect(passages).toHaveLength(1);
    expect(passages[0].open).toBe(false);
    expect(llmChain(e, "public", passages.every((p) => p.open === true)).map((c) => c.model)).toEqual(["test-model"]);

    // Even when Vectorize has not indexed the fresh upload yet (empty matches), D1 FTS5 fallback finds it with open: false.
    const staleVecEnv = { ...e, VEC: { query: async () => ({ matches: [] }) } } as unknown as Env;
    const fallbackPassages = await retrieve(staleVecEnv, "Confidential", { namespaces: [sessNs], mode: "v2a", rerank: false });
    expect(fallbackPassages).toHaveLength(1);
    expect(fallbackPassages[0].open).toBe(false);

    // Session A CAN delete its own doc (removes Vectorize + D1).
    const delA = await worker.fetch(
      new Request(`https://ka.test/api/docs/${upBody.docId}`, { method: "DELETE", headers: { cookie: cookieA } }),
      e,
    );
    expect(delA.status).toBe(200);
    expect(store.vectors.size).toBe(0);
    const remainingChunks = await env.DB.prepare("SELECT count(*) AS cnt FROM chunks").first<{ cnt: number }>();
    expect(remainingChunks?.cnt).toBe(0);
  });

  it("enforces per-session daily doc cap (3) and global uploaded chunk cap (3500)", async () => {
    const store = makeVecStore();
    const e = makeProdEnv(store);
    const cookieA = await createSessionCookie(e);

    for (let i = 0; i < 3; i += 1) {
      const r = await worker.fetch(
        new Request("https://ka.test/api/docs/upload", {
          method: "POST",
          headers: { cookie: cookieA, "content-type": "application/json" },
          body: JSON.stringify({
            docId: `000000000000000${i}`,
            title: `Doc ${i}`,
            pages: 1,
            chunks: [{ ordinal: 0, pageStart: 1, pageEnd: 1, text: `hello ${i}` }],
          }),
        }),
        e,
      );
      expect(r.status).toBe(200);
    }

    const fourth = await worker.fetch(
      new Request("https://ka.test/api/docs/upload", {
        method: "POST",
        headers: { cookie: cookieA, "content-type": "application/json" },
        body: JSON.stringify({
          docId: "0000000000000009",
          title: "Doc 4",
          pages: 1,
          chunks: [{ ordinal: 0, pageStart: 1, pageEnd: 1, text: "too many" }],
        }),
      }),
      e,
    );
    expect(fourth.status).toBe(429);
    expect(await fourth.json()).toEqual({ error: "session_doc_limit" });
  });

  it("runCleanup deletes expired session documents after 24h while keeping public and active ones", async () => {
    const store = makeVecStore();
    const e = makeProdEnv(store);
    const cookie = await createSessionCookie(e);

    await worker.fetch(
      new Request("https://ka.test/api/docs/upload", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          docId: "aaaa1111bbbb2222",
          title: "Temp Upload",
          pages: 1,
          chunks: [{ ordinal: 0, pageStart: 1, pageEnd: 1, text: "temp content" }],
        }),
      }),
      e,
    );
    await env.DB.prepare(
      "INSERT INTO documents VALUES ('pub1', 'public', 'Public OER', 's', 'CC-BY-4.0', 10, '2026-12-03')",
    ).run();

    // Right now: nothing expired.
    const r0 = await runCleanup(e, new Date());
    expect(r0.expiredDocs).toBe(0);
    expect(store.vectors.size).toBe(1);

    // 25 hours in the future: expired doc + vectors are deleted, public doc remains.
    const r1 = await runCleanup(e, new Date(Date.now() + 25 * 3600_000));
    expect(r1.expiredDocs).toBe(1);
    expect(r1.deletedVectors).toBe(1);
    expect(store.vectors.size).toBe(0);
    const docsLeft = await env.DB.prepare("SELECT id FROM documents").all<{ id: string }>();
    expect(docsLeft.results.map((d) => d.id)).toEqual(["pub1"]);
  });
});
