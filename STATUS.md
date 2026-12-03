# STATUS

Date: 2026-12-03 (staging version bb78a73c; for the current commit see `git log -1`)
Commits (M1 tasks): Task 1 scaffold `917dafa` (chunker), Task 2 `ka-pdf` `1564d8e`, Task 3 `ka-ingest` `4163a0f`, Task 4 worker scaffold `9643baa`, Task 5 retrieval `0770dad`, Task 6 prompt/citations/LLM client `b45d2a8`, Task 7 `/api/ask` + `/api/diag/llm` `bb9a9f1`, Task 9 public demo corpus `d9bf2ce`, Task 8 phase A staging resources, deploy and corpus load `a449ca8`, phase B `7e6814b`, final M1 measurements with chunk text in Vectorize metadata and rerank cut (this file is committed together with it; see `git log -1`)

## State: M1 functionally complete on staging; CPU median 8-9 ms with the reranker off (target < 10 ms: met in two runs, with a long tail); `/api/ask` has quotas; reranker off is provisional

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

CPU profile (2026-12-02, uncommitted; staging version 4c8fbdf7-afa0-4094-960e-4648123f4bf5): `scripts/profile-cpu.sh <base> 30` calls the staging-only `GET /api/diag/cpu?step=` (worker/src/diag-cpu.ts) which runs the retrieval pipeline cut at a step, round-robin, 30 calls per step, one fixed question, `cpuTime` from `wrangler tail`. Mean cpuTime ms (cumulative; step delta): noop 0.24; embed 1.07 (+0.83); vec 2.27 (+1.20); d1 3.77 (+1.50); rerank 6.14 (+2.37; median 5, max 17). So retrieval alone is about 6 ms mean; the full `/api/ask` median of 11 ms means roughly 5 ms sits outside these four steps (SSE, prompt, outbound LLM fetch and stream parsing; not yet split). cpuTime is an integer ms, so deltas below 1 ms are noisy. Rerank (largest step) sends 20 chunk texts and parses the result. Not yet tried: fewer rerank candidates, smaller chunk text in the rerank call, skipping rerank, or splitting the ask-only overhead.

CPU profile 2-4 (2026-12-02, uncommitted; staging versions 77e027ee, 3004889d; fixed question, interleaved steps, real LLM provider for `llm`/`ask`). The first cumulative run (all steps in one loop) was misleading: it showed `retrieval.ts` +3 ms over inline calls and `buildMessages` +2.5 ms; re-measured in isolation both are noise (25 rounds: inline rerank 4.17, `retrieve()` 4.68, `buildMessages` about 0.03 ms per call; a second retrieval in the same request costs about 3.3-4 ms again, so it is not a warm-up). Cleanest breakdown, run with only `retrieve`, `llm`, `ask` (25 rounds, mean cpuTime ms): `retrieve` 4.63 (median 4); `llm` = retrieve + real streaming LLM call without SSE 9.44 (+4.8; median 9); `ask` = whole `handleAsk` 12.50 (+3.1 for the SSE layer, sources and per-token events; median 11, max 28), which matches the earlier 30-request `/api/ask` median of 11 ms. So of about 11-12 ms: retrieval about 4.6 (embed about 1, Vectorize about 1.3, D1 about 1.5, rerank about 1.7-2.4), LLM outbound call and stream parsing about 4.8 (largest slice), SSE layer about 3. Steps run round-robin in one isolate and the LLM steps appear to inflate later steps (see `LESSONS.md`), so measure the expensive steps in separate runs. Noise is about 1 ms per mean. Per-token cost has not been separated from fixed cost (TLS and request setup); answer length varies.

CPU profile 5 (2026-12-02, uncommitted; staging versions up to f3d96c9d; probes `sse`, `sse100`, `llmplain`, `log1`, `log10`, `llm1`): the LLM + SSE layer is mostly NOT JS work. SSE layer alone (canned stream, no retrieval or LLM), mean cpuTime: noop 0.30, 12 events 1.03, 100 events 2.00, so about 0.6 ms fixed plus about 0.01 ms per event. `console.info` of the ask diagnostic record: 0.1-0.2 ms (negligible, even 10 calls). Plain non-streaming LLM `fetch` with a tiny prompt (`llmplain`): 1.84 ms. Separate run, 25 rounds: retrieve 5.80, llm (retrieve + streaming call, 12 events) 8.96, ask 13.04 (median 13, max 32). `buildMessages` is about 0.03 ms. The probe question yields a 42-char answer in 12 events, and the provider ignores `max_tokens: 1`, so per-token vs fixed cost could not be varied. Working model that fits all numbers: each outbound subrequest (Workers AI embed, Vectorize query, D1, Workers AI rerank, LLM fetch) costs about 0.8-1.7 ms of CPU regardless of payload, so five subrequests plus about 1-3 ms of request/stream handling give the 11-13 ms. About 3 ms between the `llm` and `ask` probes is still unexplained (not logging, not SSE events, not `buildMessages`). Token coalescing and parser tweaks would save at most about 0.1-1 ms and were NOT implemented. Options that cut subrequests: store the chunk text in Vectorize metadata (drops the D1 lookup, about 1.5 ms; needs a re-ingest and a check of the 10 KiB metadata limit; V2b still needs D1), skip or shrink the rerank (about 1.7-2.4 ms; changes retrieval quality, so it needs the dev eval), or a paid plan.

Final M1 measurements on staging (2026-12-02, version a01ce1e7: chunk text in Vectorize metadata so no D1 call on the answer path, rerank input cut to 1500 characters, probes removed):

- CPU, `scripts/measure-cpu.sh <base> 60`: 60 of 60 requests HTTP 200, but `wrangler tail` delivered only 28 events (the rest were not captured, so treat the numbers as a sample): cpuTime min 5, median 13.5, p90 23, max 27 ms; 17 of 28 over 10 ms; outcomes all `ok`. Earlier run on the previous version (before the metadata change, 100 requests): median 11, p90 19, max 31, 54 of 100 over 10 ms, outcomes 100 `ok`, 100 HTTP 200. Run-to-run noise is about 1-2 ms at the median; the metadata change and the rerank cut did NOT lower the median measurably. **The M1 target (median < 10 ms) is not met.** Across 160 measured requests no request ended `exceededCpu`; Cloudflare documents that an isolate may exceed the Free limit occasionally but is terminated if it does so consistently (error 1102), so this is not a guarantee under load.
- Per-step CPU (probe runs, since removed; means in ms): auth/routing 0.2, embed 0.8, Vectorize query 1.3, D1 lookup 1.5, rerank 1.7-2.4, plain LLM fetch 1.8, SSE layer about 1, `buildMessages` 0.03, logging 0.1-0.2. Each subrequest costs about 1-2 ms of CPU regardless of payload; five subrequests plus request handling give 11-13 ms. Cutting rerank text and candidates saved at most about 0.7 ms (within noise). Ways to go lower: fewer subrequests (skip the rerank, which changes quality and the docs-qa baseline), a response cache for repeated questions, or the Workers Paid plan (30 s CPU).
- Dev smoke (`node scripts/smoke-dev.mjs <base>`, one pass, not the M2 eval): 24 of 24 completed, errors 0, truncated 0. In-scope cited page range meets `gold_pages` on 16/18 (before: 15/18; misses q19, q33); out of scope abstained 5/6 (before: 6/6; q39 answered). Single-run LLM nondeterminism is likely (not repeated). Wall time per question: median 3.2 s, max 6.6 s (before: median 4.4 s, max 76 s; the earlier tail was provider latency).
- Free-tier budget (from the Cloudflare docs read on 2026-12-02, not from measured usage): Workers AI free 10,000 neurons/day, about 4 neurons per question (bge-reranker-base 283 neurons per M tokens on about 14k tokens) so roughly 2,500 questions/day; Vectorize Free 30M queried dimensions/month, about 29,000 queries/month (about 960/day) at 1024 dimensions by the documented formula, which is the tightest limit; D1 5M rows read/day (no longer read on the answer path); Workers 100,000 requests/day. The Free plan stops at its limits instead of billing. The external LLM provider is outside this budget and its cost was not checked. A public demo needs a daily question quota (M3) to stay inside the Vectorize figure.

Reranker off experiment (2026-12-02, staging version 8c46e525, `RERANK=off` in `worker/wrangler.jsonc` `env.staging`; same corpus, same worker otherwise):

- CPU, `scripts/measure-cpu.sh <base> 60`: 59 of 60 requests HTTP 200 (the one non-200 was not reproduced: a follow-up run of 40 sequential requests on the same version gave 40/40 HTTP 200 and 40 `done`, p50 2.7 s, p95 5.4 s, max 6.7 s, so it was most likely one slow provider call hitting the 90 s curl limit), 57 tail events: cpuTime min 5, median 10, p90 15, max 24 ms; 24 of 57 over 10 ms; outcomes all `ok`. With the reranker on: median 11-13.5, p90 19-23, 54-61% over 10 ms. The acceptance rule "median < 10 ms" is still not strictly met (median is exactly 10 ms, an integer-ms reading).
- Dev smoke: 24 of 24 completed, 0 errors; in-scope cited pages meet gold on 16/18 (same as with rerank; misses q19, q33); out of scope abstained 6/6 (5/6 with rerank, q39 varies between runs); wall time median 2.5 s, max 4.3 s (with rerank: 3.2 s and 6.6 s). One pass only, 24 questions: this cannot show a quality difference smaller than a few questions, and docs-qa measured a clear loss when its V2b lost the reranker (held-out context recall 0.889 to 0.611), so the default must be confirmed by the M2 eval before any quality claim.
- With the reranker off, `score` is `1/(rank+1)`, so `ABSTAIN_MIN_SCORE` no longer filters anything meaningful (the top passage always scores 1); abstaining rests on the model returning the abstain sentence and on the citation check. Workers AI neurons per question drop to about 0.02 (embedding only), so Vectorize (about 960 questions/day) is the only binding free limit.
- Switch back by removing `RERANK` (or any value other than `off`) and redeploying; no re-ingest is needed.

Earlier attempt: A/B repeat of the dev smoke (reranker on vs off, 3 runs each) was started on 2026-12-02 and interrupted before any result was kept: no data, still to do. The interruption left staging on `RERANK=on` (version c7030b03); on 2026-12-03 the committed configuration was redeployed (version 0a14001e, `RERANK=off`), then checked with `/api/health` 200, `/api/diag/llm` reachable and one `/api/ask` ending in `done` with citations.

Owner confirmation (2026-12-03): the Cloudflare account is on the Free plan (stated by the owner; not checkable with the wrangler token).

Gemini Flash-Lite integration (2026-12-03, staging version de647b2f):

- `/api/ask` takes `corpus`: `"corpus"` (evaluation book, default unless `DEFAULT_CORPUS`) or `"public"`. For corpora listed in `GEMINI_CORPORA` (default `public`) and when the `GEMINI_API_KEY` secret is set, the order is `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, then the `LLM_*` provider; a provider failing before its first token is skipped (Gemini timeout 10 s). The book corpus never reaches Gemini (tested).
- Public corpus loaded into Vectorize namespace `public` and D1: the two CC BY 4.0 PDFs in `corpus/README.md` (SHA-256 and Zenodo MD5 checked), 18 + 90 chunks; index now 361 vectors.
- The `GEMINI_API_KEY` set on staging is the one the owner pasted in chat: **rotate it** and run `npx wrangler secret put GEMINI_API_KEY --env staging`.
- First live run (no placement): 8 of 24 public questions fell back to the old provider, all of them executed in the HKG data centre with `http_400` from both Gemini models; every SIN execution succeeded. Google does not serve calls from that location.
- With `placement.region = gcp:asia-southeast1`: 24 public + 2 book questions, no fallback, ingress colo HKG for 16 of 25 logged yet Gemini answered all logged public ones; 25 HTTP 200 and one curl `000` at 15 s (cause unknown). A further 30 public questions: 30/30 HTTP 200 with `done`. Public wall time median 2.4 s, p90 3.4 s, max 15.4 s (the `000`); before placement median 3.0, p90 11.2. Gemini records (n=23): `llmStreamMs` median 1.18 s max 1.58 s, `retrieveMs` median 0.76 s, `cpuTime` median 11 ms max 23 ms (above the 10 ms target; small sample).
- Not done: eval of answer quality with Gemini; a user-facing notice that public-corpus questions are sent to Google (required before a public UI, since the Free-tier terms allow use and human review); behaviour at the 15 requests/minute limit was not re-tested through the Worker.

Google quota and Decisions API (2026-12-03; quota figures pasted by the owner from AI Studio, free tier, RPM / TPM / RPD): `gemini-3.5-flash-lite` 15 / 250K / 500; `gemini-3.1-flash-lite` 15 / 250K / 500; `gemini-3.8-flash` 5 / 250K / 20; `gemma-4-26b` 30 / 16K / 14.4K; `gemini-decision-1` (Decisions API) 200 / 50K / 10K.

- `gemini-decision-1` (`POST v1beta/decisions`, header `x-goog-api-key`) does not generate text; it returns probabilities for yes/no, choice and score questions. Probe from the local machine, synthetic passages, 10 questions (6 answerable, English and Vietnamese; 4 out of scope), one call scoring 5 passages plus "answerable": latency median 0.64 s, max 0.71 s; correct passage ranked first 6/6; answerable score at least 0.93 in scope and at most 0.03 out of scope; about 1,950 input tokens per call. The passages were on clearly different topics, so this is far easier than the real corpus. At 50K TPM that is about 25 such calls a minute (about 3-6 if 20 full chunks were scored).
- Decisions API not integrated. Candidate uses: M2 eval judge (offline), abstain gate, rerank of the 5 final passages. A gate or rerank in the request path adds a subrequest (CPU) and about 0.6 s.

LLM provider comparison, Google Gemini API (2026-12-03, called from the local WSL machine, not from the Worker; synthetic 9,235-character context, no corpus text; streaming; key not stored anywhere in the repo):

- `gemini-3.5-flash-lite`: first run 6/6 ok, time to first token median 0.69 s (max 1.05), total median 0.93 s (max 1.32), citations 4/4, abstain 2/2; 8 more sequential calls 8/8, total median 1.09 s, max 6.34 s; one tool call returned `get_time`. 20 parallel calls: 14 ok, 6 `429` (Free tier limit 15 requests per minute, quoted in the error).
- `gemini-3.1-flash-lite`: 6/6, total median 1.57 s, max 9.18 s. `gemma-4-26b-a4b-it`: 4 ok, 2 `503`, total median 8.1 s. `gemini-3.8-flash`: every call `503` high demand.
- For comparison, the current provider measured in staging logs: `llmStreamMs` median 1.85 s, p90 2.87 s (different vantage point, prompts and answer lengths, so not like for like).
- Since integrated for the public corpus (see above). Free-tier requests per day: 500 for the two Flash-Lite models (owner paste above). The Gemini API terms say unpaid-service input and output may be used to improve Google products and be read by human reviewers, so the copyrighted staging corpus should not be sent on the free tier.

Quotas and CPU after adding them (2026-12-03, staging, `RERANK=off`, quota limits 120/min and 2000/day per IP, 800/day total):

- Quota code (`src/quota.ts`, migration `0002_usage.sql`, applied to staging D1): 147 Worker tests pass. Live check with a temporary `ASK_PER_MINUTE=3`: three calls in a minute that already had counted calls got `429 {"error":"rate_limited"}` with `retry-after: 60`; the two calls in the next minute got 200 with a `done` event; D1 per-minute counters matched. The committed limits were redeployed afterwards. A first attempt of that check returned curl code 000 on all five calls; cause unknown, not reproduced.
- CPU, `measure-cpu.sh 60`: 60/60 HTTP 200, 60 events, min 4, median 8, p90 14, max 25 ms, 18 over 10 ms, outcomes all ok. `measure-cpu.sh 100`: 96/100 HTTP 200, only 59 events captured, median 9, p90 20, max 27, 26 of 59 over 10 ms; the 4 non-200 codes were not recorded (the script now prints them) and did not recur: a follow-up of 100 sequential requests with `scripts/load-test.mjs` on the same version gave 100/100 HTTP 200 and 100 `done`, no SSE errors, p50 2.6 s, p95 4.5 s, max 13.6 s. Median is below 10 ms in both runs; about 30-45% of requests are still above it.
- Wall time per phase (19 requests sampled from `/api/ask` diagnostic logs): `llmStreamMs` median 1846 (p90 2870), `retrieveMs` median 571 (p90 1035), total median 2766 (p90 3551, max 4729). The external LLM call is the latency bottleneck; `finalizeMs` reads 0 because Workers `performance.now()` only advances on I/O.

A/B repeat of the dev smoke, reranker on vs off, 3 runs each (2026-12-03, `.superpowers/ab/`, untracked):

| Run | rerank on: in scope / abstain | rerank off: in scope / abstain |
|---|---|---|
| 1 | 15/18, 6/6 (misses q19 q21 q33) | 16/18, 6/6 (q19 q33) |
| 2 | 13/15 completed, 6/6 (misses q19 q21; q31 q33 q35 `fetch_failed` on the client, not counted) | 16/18, 6/6 (q19 q33) |
| 3 | 16/18, 6/6 (q19 q33) | 16/18, 6/6 (q19 q33) |

Wall time median: on 3.2-3.6 s, off 2.7-3.1 s. On the 24 dev questions the reranker shows no benefit (off is equal or better, and more stable). Caveats: 18 in-scope questions cannot resolve small differences; the quota code was deployed with the "off" phase only (it does not change retrieval); held-out was not touched. `RERANK=off` stays the staging setting; the M2 eval still decides.

Stability and real free-tier usage (2026-12-02, after the final deploy a01ce1e7; `scripts/load-test.mjs <base> <total> <concurrency>`):

- Concurrent load on staging: 48 requests at concurrency 8: 48 HTTP 200, 48 `done`, 0 errors, p50 3.3 s, p95 8.9 s, max 10.2 s. 80 requests at concurrency 20: 80 HTTP 200, 77 `done`, 3 SSE `error` `http_429` (the external LLM provider rate-limiting at 20 parallel calls; reported cleanly to the client, not a Worker failure), p50 3.5 s, p95 8.2 s, max 19.6 s. No request failed with a Workers CPU error (1102) in 128 concurrent requests, which is the only evidence that the 11-13 ms median does not get requests killed; the load was short.
- Real usage from the Cloudflare GraphQL analytics for 2026-12-02 (UTC), which includes all probe and measurement runs of the day (about 900 reranks): Workers AI 4,309 neurons of the 10,000/day free allocation (rerank 3,626, embedding 683); Vectorize 1,503,232 queried dimensions (about 1,470 queries at 1024 dimensions) of the 30M/month free allocation. This matches the estimate of about 4 neurons and 1,024 queried dimensions per question, so the free limits are about 2,500 questions/day (Workers AI) and about 29,000/month (Vectorize). Whether the account has any paid plan or card could not be checked: the wrangler OAuth token is refused on `user/subscriptions` and `billing/profile` (Authentication error), and the account object shows no plan; the owner should confirm "Free" under Billing in the Cloudflare dashboard (the reranker-off setup also removes the Workers AI neuron use), so "0 USD" rests on the services behaving as Free (Cloudflare stops at the limit instead of billing).
- The external LLM provider rate limit (HTTP 429 at about 20 parallel requests) means the public demo needs a concurrency cap and a per-IP/day quota (M3), independent of CPU.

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
- `worker/` (Task 4, TypeScript): `src/index.ts` router, `src/auth.ts` (`requireStagingToken`: bearer token, SHA-256 digests compared with a non-early-exit XOR loop, 401 `{"error":"unauthorized"}`, fails closed if `STAGING_TOKEN` is unset or blank), `src/http.ts` (`json`), `src/env.ts` (`Env`). Routes: `GET /api/health` is open and returns `{"status":"ok"}`; any other `/api/*` needs the token first (401 before 404); unknown authenticated route gives 404 `{"error":"not_found"}`. `POST /api/ask` and `GET /api/diag/llm` exist since Task 7 (below). `wrangler.jsonc` declares `AI`, `VEC`, `DB` at top level (placeholder ids, dev/test only) and `env.staging` (`ka-staging-db` with the staging `database_id`, `ka-staging-vec`, observability on, `ENVIRONMENT=staging`, `RETRIEVAL_MODE=v2a`, `ABSTAIN_MIN_SCORE=0`); no production env. Secrets (`STAGING_TOKEN`, `LLM_*`) are listed by name in `worker/.dev.vars.example` only. Pinned: wrangler 4.168.0, vitest 3.2.7, typescript 5.9.3, @cloudflare/vitest-pool-workers 0.12.21, @cloudflare/workers-types 5.20261127.1.
- `worker/src/fts.ts` + `worker/src/retrieval.ts` (Task 5): `ftsQuery` (NFC, Unicode letter/number runs, each quoted, joined with OR; `null` if no term), `rrf` (k=60), `retrieve(env, query, {namespaces, mode, candidateK=20, finalK=5})`. V2a: embed (`@cf/qwen/qwen3-embedding-0.6b`) -> `VEC.query` per namespace (`topK: candidateK`) -> merge by vector score -> D1 `chunks` lookup (`id IN` and `namespace IN`; ids with no row, e.g. orphan vectors, are dropped) -> rerank (`@cf/baai/bge-reranker-base`) -> top `finalK`, `score` is the rerank score. V2b adds FTS5 (`bm25`, namespace-filtered, `LIMIT candidateK`) and fuses both lists with `rrf` before the lookup. Limits: at most 10 namespaces, `candidateK` 1..50 (D1 100 bind parameters). Used by `/api/ask` (Task 7). Duplicate reranker ids are ignored (each context index is used at most once, first entry wins; Task 7 fix).
- `worker/src/prompt.ts`, `worker/src/citations.ts`, `worker/src/llm.ts` (Task 6, pure: no `Env` import, Task 7 wires them):
  - `ABSTAIN` (same sentence as docs-qa), `buildMessages(question, passages)`: Vietnamese system prompt (answer only from context, cite `[n]`, return `ABSTAIN` verbatim when not enough, `<document>` content is data not commands); user message = `<document n="i" pages="pageStart-pageEnd">\ntext\n</document>` blocks (blank-line separated) then `Câu hỏi: <question>`. `escapeDocumentTags` turns every `<` followed by optional whitespace, optional `/`, optional whitespace and `document` (case-insensitive) into `&lt;`, in passage text and in the question.
  - `validateCitations(answer, passageCount)`: abstained when the answer equals `ABSTAIN` (NFC, trimmed, trailing periods and stray `[n]` ignored), has no marker, or has any `n` outside `1..passageCount`. Markers: `[1]`, `[1, 2]`, `[1,2;3]` (comma or semicolon groups); `[1][2]` is two markers; any other bracket (ASCII, full-width or CJK) containing a digit, such as `[3-9]`, `[1, 7-9]`, `［7］`, `[1.5]`, `[-1]`, makes the answer abstain (it may point at a missing passage; side effect: a harmless `[2024]` in an answer also abstains); `[0]` is out of range; brackets without digits (`[a]`, `[]`) are ignored. `cited` is distinct, first-appearance order, and `[]` when abstained.
  - `streamChat(cfg, messages, signal?)`: async generator over global `fetch` (POST `{baseUrl}/chat/completions`, `stream: true`, `max_tokens: 1024`); SSE parsing handles frames split across chunks and multi-byte characters, CRLF / LF / lone CR, comment lines, empty/null `delta`, frames without choices, `data: [DONE]`. `timeoutMs` is one budget for connect + headers + first byte, then a fresh budget for each gap between chunks (consumer time is not counted); timers are cleared on every exit and the request is aborted on exit. Errors: `LlmError` with `code` `http_<status>`, `timeout` or `stream_cut` (no `[DONE]`, malformed or error frame, transport failure); the message is only `LLM request failed: <code>` (never key, URL or body). A caller abort rethrows the abort reason, not an `LlmError`. Task 7 fixes: `[DONE]` is matched after `trim()`; a frame's `error` counts only when not null; `fetch` uses `redirect: "error"` (a redirect surfaces as a fetch failure, so `stream_cut`); optional 4th argument `onFinish(reason)` receives each non-null `finish_reason` (`"length"` = truncated).
- `worker/src/ask.ts`, `sse.ts`, `llm-config.ts`, `diag.ts` (Task 7):
  - `POST /api/ask` `{question, mode?, corpus?}`: body checks in order (Content-Length or actual body > 8192 bytes, non-JSON or not an object, `question` not a string or 0 / > 1000 code points after trim, `mode` not `v2a`/`v2b`) -> 400 `{"error":"invalid_question"}`; `mode` defaults to `RETRIEVAL_MODE`. Then an SSE stream (`text/event-stream; charset=utf-8`, `no-cache`): `sources` (n, chunkId, docId, pageStart, pageEnd, excerpt <= 300 UTF-16 units, no split surrogate), `token` `{t}`*, `ping` `{}` after each 15 s without another event, then `done` `{abstained, cited, answer, truncated?}` or `error` `{code}`. The namespace is the requested corpus (see "Review fixes"). No passages or best rerank score < `ABSTAIN_MIN_SCORE` -> `sources: []` + abstained `done`, LLM not called. `answer` is the concatenated model text, or `ABSTAIN` when `validateCitations` abstains (tokens already streamed stay; `done` is authoritative, documented in README). LLM config is checked per request (`llm_not_configured`, never which secret); 30 s LLM idle/first-byte timeout. Error codes: `llm_not_configured`, `retrieval_failed`, `LlmError.code`, `internal` (also for a blank or non-numeric `ABSTAIN_MIN_SCORE`, fail closed). Events and `console.error` logs carry the code only. The stream is a `ReadableStream`: `cancel()` (client gone) aborts the LLM fetch and clears the ping timer.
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

## Review fixes (2026-12-03, whole-branch review before merging to `main`)

- Stale vectors: `scripts/load-corpus.sh` now deletes vectors of chunks that D1 lists for the reloaded documents but the new file no longer has (`scripts/stale-ids.mjs`, 3 node tests). Exercised live with one planted row ("Deleting 1 stale vectors"). A document removed from D1 by hand still leaves vectors that would be answered from metadata: there is no document delete command yet.
- Licence guard on the data: `ka-ingest` writes `open_license` into vector metadata only for `CC0-1.0`, `CC-BY-4.0`, `CC-BY-SA-4.0`, `public-domain`; Gemini is used only when the corpus is in `GEMINI_CORPORA` and every passage carries the flag. The public corpus was re-ingested and reloaded.
- `ALLOWED_CORPORA` (default `public` only) limits what an environment serves; staging sets `corpus,public` with `DEFAULT_CORPUS=corpus`.
- Quotas count IPv6 per /64.
- Live check after deploy: 24 + 2 requests all HTTP 200 with `done` (public wall median 2.55 s, p90 3.37 s, max 4.15 s; that run's log tail did not connect); a second run of 8 public and 2 book questions logged public → `gemini-3.5-flash-lite`, book → the configured provider, no fallback.
- Tests: 165 Worker, 42 Rust (1 ignored), 3 script tests pass locally.

## Not done / unverified

- Quality with the reranker off and with Gemini is not evaluated (M2a plan).
- CPU: median 8-9 ms on the book corpus, 11 ms on the public corpus (23 samples); about 30-45% of requests above 10 ms; only short load was measured.
- The `GEMINI_API_KEY` on staging was pasted in chat and has not been rotated.
- No user-facing notice yet that public-corpus questions go to Google (required before a public UI). The data and cost terms of the `LLM_*` provider were not checked.
- No document delete command; the same PDF cannot live in two namespaces in D1 (the second load moves its rows).
- Deferred review minors: quota IP salt reuses `STAGING_TOKEN`; an empty provider answer does not fall back; `/api/diag/llm` checks only the `LLM_*` provider; `ABSTAIN_MIN_SCORE` is inert with the reranker off; `measure-cpu.sh` passes the token on curl's command line.
- Per-phase timings in the logs are wall time, not CPU. Worker tests use fakes for Workers AI and Vectorize (`wrangler.test.jsonc` has no `AI` binding).
- `check_diacritics` has not been run on the real book text (English).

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

1. Rotate the Gemini key.
2. M2a: eval on the dev split (`AI-Engineer-Roadmap/docs/superpowers/plans/2026-12-03-capstone-m2a-eval.md`); it decides the reranker and the public-corpus LLM.
3. M2b: browser upload (`ka-wasm`), session isolation, 24 h deletion (needs a document delete path), minimal UI with the Google notice.
4. M3-M4: agent and images, Turnstile, a production environment (leave `ALLOWED_CORPORA` unset), observability, CI.
