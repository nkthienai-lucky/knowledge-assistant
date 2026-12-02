# STATUS

Date: 2026-12-02
Commits: Task 1 scaffold `917dafa` (chunker), Task 2 `ka-pdf` `1564d8e`, Task 3 `ka-ingest` `4163a0f`, Task 4 worker scaffold `9643baa`, Task 5 retrieval `0770dad`, Task 6 prompt/citations/LLM client `b45d2a8`, Task 7 `/api/ask` + `/api/diag/llm` `bb9a9f1`, Task 9 public demo corpus `d9bf2ce`, Task 8 phase A staging resources, deploy and corpus load (this file is committed together with it; see `git log -1`)

## State: M1 in progress (staging live end to end; CPU acceptance NOT met)

Staging (2026-12-02, Cloudflare account f83eb63fedf9218bc58e2a7aa159fa6a):

- Worker `knowledge-assistant-staging`: https://knowledge-assistant-staging.khackho01125.workers.dev (every `/api/*` route except `/api/health` needs the bearer token; the URL itself is not secret). Version at first deploy 7d2cff68-204b-4441-8d79-fbae4a2a8978 (secret change then created d9991eb8-...).
- D1 `ka-staging-db` (id 76d79221-b289-4af0-93ec-0ec3e2a8a1b6, APAC), migration `0001_init.sql` applied. Vectorize `ka-staging-vec` (1024 dims, cosine).
- Corpus: English Vocabulary in Use Pre-Intermediate (doc_id 3a357be041df101c, namespace `corpus`, license "copyrighted; staging eval only", staging only, never production). 265 pages, 2 empty, 253 chunks. D1: `chunks` 253, `chunks_fts` 253, `documents` 1. Vectorize `vectorCount` 253 (it read 0 for the first ~2 minutes after the upsert, then 253; see `LESSONS.md`).
- Live checks: `GET /api/health` 200; `POST /api/ask` without token 401; with token 200 and an SSE `error` event `llm_not_configured` (proves auth and routing; retrieval is NOT exercised yet because `answer()` checks the LLM config first).
- Secrets set on staging: `STAGING_TOKEN`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (OpenAI-compatible provider, model `jpt/gpt-5.6-luna`; values never recorded; only `STAGING_TOKEN` is also in gitignored `worker/.dev.vars`).

Task 8 phase B (2026-12-02; first pass after a449ca8, rerun after fix `19ef879`; the first pass was blocked, see `LESSONS.md`):

- Fix `19ef879`: `compatibility_flags: ["fetch_redirect_error"]` in `worker/wrangler.jsonc` (top level, inherited by `env.staging`). The deployed runtime rejects `fetch(..., { redirect: "error" })` without it, which made every LLM call fail. `wrangler.test.jsonc` cannot carry the flag (local workerd 1.20260310.1 does not know it). Redeployed staging, version f15457a8-3922-442c-8140-e25ab1e17c73.
- `GET /api/diag/llm`: `{"reachable":true,"toolCallOk":true,"latencyMs":1418}` (provider model `jpt/gpt-5.6-luna`, OpenAI-compatible; URL and key not recorded).
- CPU (`scripts/measure-cpu.sh <base> 30`, full answers now): 30 of 30 requests 200, 30 tail events. cpuTime min 7, median 11, p90 21, max 30 ms; 21 of 30 over 10 ms. **M1 acceptance (median < 10 ms) is NOT met.** Per the brief, no optimisation was attempted; the owner decides. (Retrieval-only, before the fix: median 9, p90 14, max 17; so streaming a real answer adds about 2 ms at the median.) Note `cpuTime` is an integer ms and the Workers Free CPU limit is 10 ms per request; p90 and max are above it, so some requests risk being cut off on the Free plan.
- Dev smoke (`node scripts/smoke-dev.mjs <base>`, one pass, a smoke and not the M2 eval): 24 of 24 completed, errors 0, truncated 0. In-scope: cited page range meets `gold_pages` on 15/18 (fact 10/10, multi_chunk 1/1, rare_keyword 1/1, reasoning 3/6); the three misses are q19 (cited 248-249, gold 144), q21 (cited 162-163, gold 164) and q33 (abstained, gold 155). Out of scope: abstained 6/6. Wall time per question: median 4.4 s, max 76 s (q35); eight questions took more than 20 s, which is provider latency (diag alone was 1.4 s), not CPU.

Redeploy and re-test:

```bash
cd worker
npx wrangler deploy --env staging
printf %s "$VALUE" | npx wrangler secret put LLM_API_KEY --env staging   # same for LLM_BASE_URL, LLM_MODEL
B=https://knowledge-assistant-staging.khackho01125.workers.dev
curl $B/api/health
curl -H "Authorization: Bearer $STAGING_TOKEN" $B/api/diag/llm
../scripts/measure-cpu.sh $B 30 && node ../scripts/smoke-dev.mjs $B
```

Reload the corpus (needs `CLOUDFLARE_ACCOUNT_ID` and a token with Workers AI for the embedding step; unset `CLOUDFLARE_API_TOKEN` before `load-corpus.sh` so wrangler uses its own login):

```bash
cargo run --release -p ka-ingest -- --pdf "$KA_BOOK_PDF" --namespace corpus \
  --title "English Vocabulary in Use Pre-Intermediate" --source local \
  --license "copyrighted; staging eval only" --out /tmp/ka-ev
(cd worker && ../scripts/load-corpus.sh staging /tmp/ka-ev)
npx wrangler d1 execute ka-staging-db --remote --env staging --command "SELECT count(*) FROM chunks"
npx wrangler vectorize info ka-staging-vec
```

## What exists

- Cargo workspace (edition 2024, members `crates/*`).
- `crates/ka-chunk`: `Page`, `Chunk`, `ChunkConfig` (512 / 64 words), `normalize_text` (NFC, whitespace collapsed), `chunk_pages` (page-aware, overlapping windows, ids `"{doc_id}:{ordinal:05}"`).
- `crates/ka-pdf`: `extract_pages` (per-page text, 1-based, normalized; `Extractor::Lopdf` default or `PdfExtract`; 300-page limit; library panics become `PdfError::Parse`), `quality` (page < 50 chars is empty; `scanned` when more than half are empty), `check_diacritics` (Rust port of `docs-qa` `check_diacritics`, min ratio 0.9, min 1000 chars, no `nfd_ratio`).
- `crates/ka-ingest`: CLI `ka-ingest --pdf --namespace --title --source --license --out [--extractor lopdf|pdf-extract] [--dry-run]`. Reads the PDF, `doc_id` = first 16 hex of SHA-256 of the file, refuses scanned PDFs ("no text layer") and PDFs with no chunks, chunks with `ka_chunk` defaults, embeds with Workers AI `@cf/qwen/qwen3-embedding-0.6b` over the REST API (batches of 32; retries 429, 5xx and transport errors 3 times after the first try, waits 1 s, 2 s, 4 s; the token never appears in errors or `Debug`). Writes `vectors.ndjson` (Vectorize format) and `d1.sql` (delete-then-insert by `doc_id`, one INSERT per row, safe to re-run); `--dry-run` skips embedding and writes `chunks.jsonl` plus `d1.sql`. Embedding needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (optional `CLOUDFLARE_API_BASE_URL`).
- `worker/migrations/0001_init.sql`: D1 schema (`documents`, `chunks`, `chunks_fts` FTS5) created in Task 3 so `d1.sql` can be tested; consumed unchanged by the Worker tests.
- `worker/` (Task 4, TypeScript): `src/index.ts` router, `src/auth.ts` (`requireStagingToken`: bearer token, SHA-256 digests compared with a non-early-exit XOR loop, 401 `{"error":"unauthorized"}`, fails closed if `STAGING_TOKEN` is unset or blank), `src/http.ts` (`json`), `src/env.ts` (`Env`). Routes: `GET /api/health` is open and returns `{"status":"ok"}`; any other `/api/*` needs the token first (401 before 404); unknown authenticated route gives 404 `{"error":"not_found"}`. `POST /api/ask` and `GET /api/diag/llm` exist since Task 7 (below). `wrangler.jsonc` declares `AI`, `VEC`, `DB` at top level (placeholder ids, dev/test only) and `env.staging` (`ka-staging-db` with `database_id` `REPLACE_IN_TASK_8`, `ka-staging-vec`, observability on, `ENVIRONMENT=staging`, `RETRIEVAL_MODE=v2a`, `ABSTAIN_MIN_SCORE=0`); no production env. Secrets (`STAGING_TOKEN`, `LLM_*`) are listed by name in `worker/.dev.vars.example` only. Pinned: wrangler 4.168.0, vitest 3.2.7, typescript 5.9.3, @cloudflare/vitest-pool-workers 0.12.21, @cloudflare/workers-types 5.20261127.1.
- `worker/src/fts.ts` + `worker/src/retrieval.ts` (Task 5): `ftsQuery` (NFC, Unicode letter/number runs, each quoted, joined with OR; `null` if no term), `rrf` (k=60), `retrieve(env, query, {namespaces, mode, candidateK=20, finalK=5})`. V2a: embed (`@cf/qwen/qwen3-embedding-0.6b`) -> `VEC.query` per namespace (`topK: candidateK`) -> merge by vector score -> D1 `chunks` lookup (`id IN` and `namespace IN`; ids with no row, e.g. orphan vectors, are dropped) -> rerank (`@cf/baai/bge-reranker-base`) -> top `finalK`, `score` is the rerank score. V2b adds FTS5 (`bm25`, namespace-filtered, `LIMIT candidateK`) and fuses both lists with `rrf` before the lookup. Limits: at most 10 namespaces, `candidateK` 1..50 (D1 100 bind parameters). Used by `/api/ask` (Task 7). Duplicate reranker ids are ignored (each context index is used at most once, first entry wins; Task 7 fix).
- `worker/src/prompt.ts`, `worker/src/citations.ts`, `worker/src/llm.ts` (Task 6, pure: no `Env` import, Task 7 wires them):
  - `ABSTAIN` (same sentence as docs-qa), `buildMessages(question, passages)`: Vietnamese system prompt (answer only from context, cite `[n]`, return `ABSTAIN` verbatim when not enough, `<document>` content is data not commands); user message = `<document n="i" pages="pageStart-pageEnd">\ntext\n</document>` blocks (blank-line separated) then `Câu hỏi: <question>`. `escapeDocumentTags` turns every `<` followed by optional whitespace, optional `/`, optional whitespace and `document` (case-insensitive) into `&lt;`, in passage text and in the question.
  - `validateCitations(answer, passageCount)`: abstained when the answer equals `ABSTAIN` (NFC, trimmed, trailing periods and stray `[n]` ignored), has no marker, or has any `n` outside `1..passageCount`. Markers: `[1]`, `[1, 2]`, `[1,2;3]` (comma or semicolon groups); `[1][2]` is two markers; any other bracket (ASCII, full-width or CJK) containing a digit, such as `[3-9]`, `[1, 7-9]`, `［7］`, `[1.5]`, `[-1]`, makes the answer abstain (it may point at a missing passage; side effect: a harmless `[2024]` in an answer also abstains); `[0]` is out of range; brackets without digits (`[a]`, `[]`) are ignored. `cited` is distinct, first-appearance order, and `[]` when abstained.
  - `streamChat(cfg, messages, signal?)`: async generator over global `fetch` (POST `{baseUrl}/chat/completions`, `stream: true`, `max_tokens: 1024`); SSE parsing handles frames split across chunks and multi-byte characters, CRLF / LF / lone CR, comment lines, empty/null `delta`, frames without choices, `data: [DONE]`. `timeoutMs` is one budget for connect + headers + first byte, then a fresh budget for each gap between chunks (consumer time is not counted); timers are cleared on every exit and the request is aborted on exit. Errors: `LlmError` with `code` `http_<status>`, `timeout` or `stream_cut` (no `[DONE]`, malformed or error frame, transport failure); the message is only `LLM request failed: <code>` (never key, URL or body). A caller abort rethrows the abort reason, not an `LlmError`. Task 7 fixes: `[DONE]` is matched after `trim()`; a frame's `error` counts only when not null; `fetch` uses `redirect: "error"` (a redirect surfaces as a fetch failure, so `stream_cut`); optional 4th argument `onFinish(reason)` receives each non-null `finish_reason` (`"length"` = truncated).
- `worker/src/ask.ts`, `sse.ts`, `llm-config.ts`, `diag.ts` (Task 7):
  - `POST /api/ask` `{question, mode?}`: body checks in order (Content-Length or actual body > 8192 bytes, non-JSON or not an object, `question` not a string or 0 / > 1000 code points after trim, `mode` not `v2a`/`v2b`) -> 400 `{"error":"invalid_question"}`; `mode` defaults to `RETRIEVAL_MODE`. Then an SSE stream (`text/event-stream; charset=utf-8`, `no-cache`): `sources` (n, chunkId, docId, pageStart, pageEnd, excerpt <= 300 UTF-16 units, no split surrogate), `token` `{t}`*, `ping` `{}` after each 15 s without another event, then `done` `{abstained, cited, answer, truncated?}` or `error` `{code}`. Namespace `["corpus"]`. No passages or best rerank score < `ABSTAIN_MIN_SCORE` -> `sources: []` + abstained `done`, LLM not called. `answer` is the concatenated model text, or `ABSTAIN` when `validateCitations` abstains (tokens already streamed stay; `done` is authoritative, documented in README). LLM config is checked per request (`llm_not_configured`, never which secret); 30 s LLM idle/first-byte timeout. Error codes: `llm_not_configured`, `retrieval_failed`, `LlmError.code`, `internal` (also for a blank or non-numeric `ABSTAIN_MIN_SCORE`, fail closed). Events and `console.error` logs carry the code only. The stream is a `ReadableStream`: `cancel()` (client gone) aborts the LLM fetch and clears the ping timer.
  - `GET /api/diag/llm` (staging only, else 404; token required): one non-streaming completion with a single `get_time` tool, 30 s timeout, `redirect: "error"`; returns `{reachable, toolCallOk, latencyMs, error?}` with error codes `llm_not_configured`, `timeout`, `unreachable`, `http_<status>`, `invalid_response`; never the provider body.
- `scripts/load-corpus.sh <env> <out-dir>`: runs `wrangler vectorize upsert ka-<env>-vec` and `wrangler d1 execute ka-<env>-db --remote`. Run for real on staging on 2026-12-02 (253 vectors, 253 chunk rows).
- `scripts/measure-cpu.sh <base> <n>` (tails `knowledge-assistant-staging`, sends `n` dev questions, prints min/median/p90/max `cpuTime` and the count over 10 ms; `wrangler tail --format json` prints pretty-printed objects with a top-level integer `cpuTime` in ms, so values below 1 ms show as 0) and `scripts/smoke-dev.mjs <base>` (prints per-question rows, then hits, abstained, truncated and wall time; 24 dev questions from `../docs-qa/eval/protocol-v2/questions.jsonl`; page hit = a cited source's page range meets `gold_pages`; out_of_scope must abstain). `.env.example` lists variable names only.

## Verified

- `cargo test -p ka-chunk` and `cargo clippy -p ka-chunk --all-targets -- -D warnings` pass locally (2026-12-02).
- `cargo test -p ka-pdf` (12 pass, 1 ignored) and `cargo clippy -p ka-pdf --all-targets -- -D warnings` pass locally (2026-12-02).
- `cargo test -p ka-ingest` (18 pass: SQL escaping and idempotency on rusqlite with the real migration, NDJSON shape, scanned-PDF refusal, embed batching/retry/token-redaction with mocked HTTP) and `cargo clippy --workspace --all-targets -- -D warnings` pass locally (2026-12-02).
- Real-book dry run (release build, about 29 s): `doc_id` 3a357be041df101c (matches `docs-qa/docs/corpus.md`), 265 pages, 2 empty, 253 chunks, `d1.sql` 1.4 MB, longest statement 4.3 KB.
- Real book (`KA_BOOK_PDF=... cargo test -p ka-pdf -- --ignored`, debug build, about 24 s): Lopdf gives 265 pages, 263 with at least 50 chars, not flagged scanned.
- `check_diacritics` was compared with the Python reference on mojibake samples (replacement chars and Latin-1 mojibake: ratio 1/3, same text_chars). The `PdfExtract` extractor is only tested on a synthetic PDF, not the real book.

- Worker Task 7 (2026-12-02): `npm test` 131 tests pass (83 before + ask 31, diag 11, plus carried-fix tests in llm 5 and retrieval 1; auth test now expects 400 from `/api/ask` with `{}`); `npx tsc --noEmit` clean; `npx wrangler deploy --dry-run --env staging --outdir /tmp/ka-dry` succeeds, bundle 22.66 KiB (gzip 7.25 KiB). Fake timers cover the 15 s ping (none at 14.999 s) and the 30 s LLM timeout, with `vi.getTimerCount() === 0` after close and after a client cancel. Mutations (no abort on cancel, no timer clear on finish, ping at 14 s, missing `truncated`, `<=` threshold, length and body-cap off by one/double, duplicate rerank ids) each turned a test red; removing the timer clear inside `cancel()` alone survives because the run then ends and `finish()` clears it.
- Worker (2026-12-02): `cd worker && npm test` 83 tests pass (Task 6 adds prompt 9, citations 15, llm 23 against stubbed `fetch` with real streams and timers; mutations of the timer, escape and range checks were confirmed to fail tests; earlier: health, D1 migration incl. FTS5 applied, token checks incl. direct calls with empty/blank/undefined `STAGING_TOKEN`, test-env drift guard, `rrf`, `ftsQuery`, retrieval with fake `AI`/`VEC` over real local D1: namespace isolation, orphan vector ids, operator-laden and NFD queries, `finalK` ordering, v2a never touches `chunks_fts`); `npx tsc --noEmit` clean; `npx wrangler deploy --dry-run --env staging --outdir /tmp/ka-dry` succeeds. The tests also pass with the network namespace empty (`unshare -rn`, loopback up), so they are offline.

## Public demo corpus (Task 9, 2026-12-02)

Chosen and recorded in `corpus/README.md`: two Vietnamese PDFs from Zenodo, both CC BY 4.0 (licence read from the record pages and printed in the PDFs): "Phong trào Bình dân học vụ số" (20 pages, 18 chunks) and the OIF/UNESCO OER trainer's guide V1.1, Vietnamese translation (99 pages, 90 chunks). Both pass the scanned check and `check_diacritics` (ratio 0.979 and 0.989); `ka-ingest --dry-run` only, no embedding, nothing uploaded. The corpus is NOT loaded into production in M1 (production opens in M3-M4 with Turnstile, quota and rate limit). The PDFs are not in the repo; re-download them and check the SHA-256 in `corpus/README.md`. Roadmap page `AI-Engineer-Roadmap/docs/cores/05-AGENTS-PRODUCTION/README.md` links this repo and the M1 status (separate local commit there).

## Not done / unverified

- Task 6 `streamChat` has only been run against stubbed `fetch` responses; no real OpenAI-compatible provider was called, so real SSE quirks (for example a provider that sends `data:` frames without a trailing blank line, or error frames in another shape) are unverified. A fetch failure before any response maps to `stream_cut` (the three codes are fixed by the brief).

- `/api/ask` and `/api/diag/llm` have only run in vitest against fake AI/Vectorize, real local D1 and a stubbed `fetch`; no real LLM provider (streaming or tool calling) was called, and that a real client disconnect calls `cancel()` on the response stream in deployed workerd is not verified live. The 10 ms CPU budget is unmeasured for the full request (per-token work is one `JSON.stringify` and one enqueue).
- The 10 ms median CPU target is missed on staging (median 11 ms, see phase B); where the CPU goes (embedding call, Vectorize, D1, rerank, SSE and JSON work) has not been profiled. No decision yet: optimise, move heavy steps, or accept a paid plan.
- Smoke latency tail (up to 76 s for one answer, 8 of 24 over 20 s) with the 30 s idle/first-byte LLM timeout not triggered: not investigated.
- Worker tests use `worker/wrangler.test.jsonc`, which omits the `AI` binding: with it the vitest pool opens a remote dev session (needs network and Cloudflare login) even when no test calls AI. Tests that need AI/Vectorize must inject fakes; Vectorize has no local simulation (the pool only warns). `env.AI` is therefore undefined in tests.
- `compatibility_date` is 2026-03-10 in both `wrangler.jsonc` and `wrangler.test.jsonc` (the newest the installed workerd supports; 2026-11-01 only fell back with a warning).
- Retrieval is tested only against fakes for Workers AI and Vectorize: the real call shapes come from the 2026-12-02 spike, no live call was made from the Worker, and the 10 ms CPU budget was not measured on this TypeScript code (the spike measured a JS version at a median of 5 ms).
- Real embedding calls (2026-12-02): `ka-ingest` embedded the 253 chunks through the live Workers AI REST API using the wrangler OAuth token (45 s total), and `vectors.ndjson` / `d1.sql` were loaded into staging Vectorize and D1.
- Re-ingesting changed text: the script uses `wrangler vectorize upsert` (overwrites existing ids; not verified live). If a re-ingest produces fewer chunks, vectors of the dropped chunk ids stay in the index (D1 rows are cleaned up by `d1.sql`).
- `--namespace` must match `[a-z0-9_-]`, 1-64 bytes (checked before anything is written); a dry run and a real run remove each other's stale `chunks.jsonl` / `vectors.ndjson` in `--out`.
- PDF text extraction: Workers AI `toMarkdown` returned 0 characters on the target book (see `LESSONS.md`); the Rust `ka-pdf` extractor (lopdf) is the replacement and works on the book locally; `ka-ingest` now wires it into the artifact pipeline (dry run only on the real book).
- `check_diacritics` has not been run on the real book text (English book, so it is not expected to be a meaningful gate there).

## How to run tests

```bash
cd worker && npm install && npm test && npx tsc --noEmit
npx wrangler deploy --dry-run --env staging --outdir /tmp/ka-dry   # no network deploy
```

Rust:

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --check
# real book (read-only, never copy into the repo):
KA_BOOK_PDF=/path/to/English-Vocabulary-in-Use-Pre-Intermediate.pdf cargo test -p ka-pdf -- --ignored
cargo run --release -p ka-ingest -- --pdf "$KA_BOOK_PDF" --namespace corpus \
  --title "English Vocabulary in Use Pre-Intermediate" --source local \
  --license "copyrighted; staging eval only" --out /tmp/ka-ev --dry-run
```

## Next steps (ranked)

1. Owner decision on the CPU miss (median 11 ms vs the 10 ms M1 acceptance): profile where CPU goes (for example split by retrieval step with `performance.now` or tail logs), then optimise or change the budget. Re-measure with `scripts/measure-cpu.sh <base> 30`.
2. Look into the answer latency tail seen in the smoke (provider vs Worker) and the three missed in-scope dev questions (q19, q21, q33) as input to M2 evaluation.
3. Decide whether to keep the `PdfExtract` extractor or drop it if Lopdf suffices.
