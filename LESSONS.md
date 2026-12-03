# LESSONS

Append-only log. Entry format: date, kind, what happened, why, what to do next time.

## 2026-12-02 WARNING: Workers AI toMarkdown returns no text for the book PDF

- What happened: `toMarkdown` returned HTTP 200 but 0 text characters on every page of the 265-page English Vocabulary PDF. The same result came back for 2 MB and 7 MB slices of it. A self-made 1-page PDF converted fine.
- Why: not determined. The success status hides the failure, and the problem looks specific to the book's PDF structure, not size.
- Next time: never treat HTTP 200 as success; assert extracted character count > 0 per page. Test extraction on the real target document before building on it, not only on a synthetic PDF.

## 2026-12-02 WARNING: Rust/WASM is too slow for the Workers Free request path

- What happened: measured query-path CPU time on Workers against the 10 ms Free limit. workers-rs: median 20 ms (p90 31 ms). Optimized Rust: 17.5 ms. Plain JS: 5 ms (max 9 ms).
- Why: likely WASM instantiation and runtime overhead on a small request handler, but this was not profiled. Only plain JS fit under 10 ms in the measurements.
- Next time: the edge request path is TypeScript. Keep Rust for ingest/offline work. Measure CPU on the target plan's limit before choosing a language for a Worker.

## 2026-12-02 WARNING: building worker-build needed vendored OpenSSL

- What happened: building `worker-build` failed for lack of OpenSSL; this WSL has no `libssl-dev` and no sudo, so it only built with vendored OpenSSL.
- Why: a native-tls dependency links the system OpenSSL.
- Next time: use `ureq` with rustls, not native-tls, in this repo. Avoid dependencies that need system C libraries.

## 2026-12-02 WARNING: a literal "?" mojibake slips past check_diacritics

- What happened: the Task 2 brief expected `check_diacritics("Ti?ng Vi?t ...")` to give a ratio below 0.9. The faithful Rust port (and the Python reference, run to confirm) gives 1.0 and `passed`, because `?` is excluded from the token class, so "Ti?ng" splits into the valid tokens "Ti" and "ng".
- Why: the tokenizer treats `?` as a separator. Only real mojibake (U+FFFD replacement characters, or UTF-8 read as Latin-1) lowers the ratio (1/3 on both samples).
- Next time: write tests from the reference's actual output, not from an assumed behaviour. The gate does not catch text where lost diacritics were replaced by a literal `?`; add a separate check if an extractor ever produces that.

## 2026-12-02 WARNING: httpmock cannot script a response sequence; the ingest embed flow is only mock-tested

- What happened: the retry test (first reply 429, then 200) needs a stateful server, which `httpmock` 0.7 does not offer without racing a second thread. The test uses a small scripted `TcpListener` server instead; `httpmock` covers batching, headers, 5xx and token redaction.
- Why: matching is by request, not by call count. Also, no live Workers AI or Vectorize call was made in this task (no credentials), so the REST path, the response shape and `vectorize upsert` re-run behaviour are unverified against the real services.
- Next time: do one small real embed (a single text) and one real `load-corpus.sh` on staging before trusting the pipeline; confirm that `vectorize upsert` overwrites existing ids (the plan said `insert`, which may skip them; the controller chose upsert).

## 2026-12-02 WARNING: an `ai` binding makes vitest-pool-workers open a remote session

- What happened: with `ai` in the wrangler config used by the vitest pool, `npm test` passed on a logged-in machine but failed under an empty network namespace (`Error while creating remote dev session ... api.cloudflare.com`), even though no test touches AI. The pool also only warns that Vectorize has no local simulation.
- Why: "AI bindings always access remote resources", so the pool creates a preview session at startup.
- Next time: keep a separate `worker/wrangler.test.jsonc` without `ai` for tests and inject fakes for AI/Vectorize; check offline with `unshare -rn sh -c 'ip link set lo up; npm test'` (loopback must be up or workerd fails for an unrelated reason).

## 2026-12-02 WARNING: compatibility_date newer than the installed workerd falls back locally

- What happened: wrangler 4.168.0 / vitest-pool-workers 0.12.21 ship a workerd that supports 2026-03-10 at most; `compatibility_date` 2026-11-01 only produces a warning and falls back locally. Whether the deployed runtime accepts it was not tested (only `deploy --dry-run`).
- Next time: if behaviour differs between local and staging, pin a date the installed workerd supports, or upgrade wrangler and the pool together.

## 2026-12-02 SUCCESS: Worker scaffold with token-first routing

- What happened: `/api/health` open, everything else under `/api/` checked for the token before routing (401 before 404); token compared via SHA-256 digests and a non-early-exit XOR loop so length does not leak; fails closed when `STAGING_TOKEN` is unset. 10 offline tests, tsc and `wrangler deploy --dry-run --env staging` pass.

## 2026-12-02 SUCCESS: retrieval tested with fakes over real local D1

- What happened: `retrieve` (V2a/V2b), `rrf` and `ftsQuery` were built TDD with fake `AI`/`VEC` objects spread into a copy of `env` and a spying `DB` wrapper (records SQL, so "v2a never touches `chunks_fts`" is asserted). Real local D1 exercised FTS5 with quotes/operators and an NFD query against NFC text.
- Why it matters: every FTS term is double-quoted and the query NFC-normalised, so user text cannot inject FTS5 syntax; the D1 lookup filters by namespace for both modes and drops orphan vector ids.
- Next time: the 10 ms CPU budget is still unmeasured for this code; measure on staging before trusting the spike's 5 ms.

## 2026-12-02 WARNING: a blank-secret test with a trimmed header proves little

- What happened: the carried auth test (`STAGING_TOKEN` of "", "   ", undefined with header `Bearer x`) also passes without the new `trim()` check, because `x` never equals those secrets. The `trim()` guard is still in place (a secret of spaces would otherwise be matchable, though HTTP header trimming makes that hard to hit).
- Next time: do not read a green test as proof of the guard; mutate the code to confirm a test can fail.

## 2026-12-02 SUCCESS: SSE client tested with real streams, timers and mutations

- What happened: `streamChat` was built TDD against `ReadableStream` bodies fed one byte at a time (split frames, split UTF-8, CR/LF across chunk edges) with real small timeouts. Mutating the code (dropping the timer clear, re-arming on the first read, disabling the tag escape, widening the range check) turned tests red; the re-arm mutation first survived, which exposed a missing test (headers and first byte must share one `timeoutMs`), now added.
- Why it matters: a timer that restarts per phase doubles the real timeout, and a timer that keeps running while the consumer is slow aborts healthy streams; both are easy to get wrong and invisible without such tests.
- Next time: mutate once before trusting a green timing test; keep the idle timer armed only around `reader.read()`.

## 2026-12-02 WARNING: LlmError text and fetch failures

- What happened: `LlmError` messages are built from the code only, and the underlying fetch/parse error is dropped (no `cause`), so a key echoed by a proxy error or provider body cannot reach logs. The cost is that all transport failures before a response become `stream_cut` (the brief fixes three codes).
- Next time: if Task 7 needs to tell "provider unreachable" from "stream cut mid-answer", add a code deliberately rather than attaching the raw error.

## 2026-12-02 FAILURE: citation regex skipped forms it did not recognise

- What happened: `validateCitations` only matched clean integer lists, so `[3-9]`, `[1, 7-9]`, `［7］` were silently ignored and `"A [1]. B [3-9]."` with 5 passages was accepted as citing only [1], while the shown text pointed at passage 9. Found in task review, not by my tests.
- Why: I treated "not a citation" and "unparseable citation" as the same thing; the second must fail closed.
- Next time: for any validator, enumerate near-miss forms of the thing being validated and make them reject, not pass. Fix: a looser digit-bearing bracket pattern; any match that is not a clean group abstains (commit "fix: reject unrecognised citation forms").

## 2026-12-02 WARNING: vi.waitFor advances fake timers

- What happened: in the diag timeout test, `vi.waitFor` polled while fake timers were on and, as documented by vitest, advanced fake time on every poll; the "not aborted at 29.999 s" assertion failed because the clock had already moved past 30 s. The ask ping test passed by luck with the same pattern.
- Next time: with fake timers, poll with a real `setTimeout` captured at module load (`until()` in `worker/test/ask.test.ts`), and assert both sides of a timing edge (nothing at 14.999 s, a ping at 15 s).

## 2026-12-02 SUCCESS: Zenodo gives a verifiable licence for open Vietnamese PDFs

- What happened: searching for a redistributable Vietnamese PDF, Zenodo records exposed a structured licence field plus MD5 through `https://zenodo.org/api/records/<id>`; the licence was also printed inside the PDFs. Four Vietnamese PDFs (20-100 pages) all had a text layer and passed `check_diacritics` (ratio 0.979-0.989).
- Why it worked: the record page, the API and the document text were three independent places to check the same licence, and the MD5 verified the download.
- Next time: confirm the licence on the record page and inside the document, keep the SHA-256 and the record DOI, and reject any file whose licence appears in only one unverifiable place. Slides and files with only a record-level licence were kept as reserves, not selected. `check_diacritics` has no CLI flag; a throwaway binary outside the repo was used.

## 2026-12-02 SUCCESS: wrangler OAuth token is enough for ingest and loading

- What happened: `ka-ingest` embedded 253 chunks through the Workers AI REST API using the wrangler OAuth token (exported as `CLOUDFLARE_API_TOKEN` without printing it), then `scripts/load-corpus.sh` (with the variable unset, so wrangler used its own login) upserted 253 vectors and ran `d1.sql` on staging. D1 `chunks` and `chunks_fts` both hold 253 rows.
- Next time: keep the two steps in separate shells or unset the variable; an exported `CLOUDFLARE_API_TOKEN` overrides the OAuth login in wrangler and may lack the D1/Vectorize scopes.

## 2026-12-02 WARNING: Vectorize reports vectorCount 0 for a while after upsert

- What happened: `wrangler vectorize upsert` returned and D1 was already complete, but `vectorize info` showed `vectorCount` 0 (empty `processedUpToMutation`) for the first ~2 minutes, then 253 (processed at 03:21:50Z).
- Next time: poll `vectorize info` before concluding the load failed or running queries; indexing is asynchronous.

## 2026-12-02 WARNING: first authenticated call right after `secret put` failed with 500 `error code: 1104`

- What happened: the first `POST /api/ask` with the token, seconds after `wrangler secret put STAGING_TOKEN`, returned HTTP 500 with the plain body `error code: 1104`. The same request a few seconds later returned 200. The unauthenticated checks passed immediately.
- Next time: after a `secret put` (which creates a new Worker version), wait a few seconds before the first check and retry once before investigating.

## 2026-12-02 WARNING: `wrangler tail --format json` output is not line-delimited and a first attempt failed on TLS

- What happened: the tail prints pretty-printed JSON objects back to back, with top-level integer `cpuTime` and `wallTime` (ms; sub-millisecond requests show 0) and prints no "connected" line, so `measure-cpu.sh` first used a line parser and a connect marker that would never have worked. It now splits objects by brace depth and probes `/api/health` until the first event arrives. One earlier tail attempt died with `ERR_TLS_CERT_ALTNAME_INVALID` for `tail.developers.workers.dev` (a certificate from an unrelated host); the next attempts worked, cause not found.
- Next time: if the tail fails with a certificate error, retry before debugging; check the output shape with one real event before writing a parser. The CPU numbers are integers, so a median of 0 means below 1 ms, not exactly zero.

## 2026-12-02 WARNING: `/api/ask` checks the LLM config before retrieval

- What happened: with no LLM secrets the staging check returns `llm_not_configured`, which proves auth and routing but not retrieval, bindings or the loaded corpus. Retrieval against the real Vectorize, D1 and reranker is still unverified until the owner sets the LLM secrets.
- Next time: do not read the staging check as a retrieval check.

## 2026-12-02 WARNING: LLM provider unreachable from the staging Worker (diag `unreachable`)

- What happened: after the owner set `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `/api/diag/llm` returned `reachable:false, toolCallOk:false, latencyMs:0, error:"unreachable"` twice, and every `/api/ask` ended with `stream_cut` after valid `sources`. The fetch fails before any HTTP response; the redacted errors (by design) hide the reason. Retrieval on staging works.
- Why it is unclear: `LlmError` and diag drop the underlying error so keys and URLs cannot leak; secrets cannot be read back, so I could not test the endpoint from outside.
- Next time: owner verifies the base URL (scheme, host, `/v1` prefix; the Worker appends `/chat/completions`) and that the provider is reachable from Cloudflare Workers (some hosts block or redirect Cloudflare egress; `redirect: "error"` turns any redirect into this failure). Consider an extra diag code that separates DNS, TLS and redirect failures. Spec 11: Workers AI fallback becomes the main model at M3 if this cannot be fixed.

## 2026-12-02 WARNING: the CPU "PASS" was measured on a path that never streamed an answer

- What happened: `measure-cpu.sh` printed PASS (median 9 ms, p90 14, max 17, 8 of 29 over 10 ms), but all 30 requests ended in `stream_cut` at the LLM call, so per-token work and the full response were not part of the measurement; the median is also 1 ms under the limit with a p90 above it.
- Next time: treat the result as retrieval-only, re-measure with a working LLM, and expect a real failure risk (rerank and embedding calls are the likely CPU cost; the Workers Free limit is 10 ms CPU per request). Integer cpuTime also hides sub-ms values.

## 2026-12-02 WARNING: smoke script cannot tell a broken provider from a bad system

- What happened: with the provider unreachable the smoke gave 24/24 errors and 0/18, 0/6 outcomes; those counts say nothing about retrieval or abstention quality. Errors are counted separately from FAIL, which is what made this visible.
- Next time: run `/api/diag/llm` first and stop if `reachable` is false; do not run 54 paid calls against a provider that is down.

## 2026-12-02 FAILURE: `fetch(..., { redirect: "error" })` is rejected by the deployed runtime without a compatibility flag

- What happened: the LLM provider looked unreachable from staging (`/api/diag/llm` `unreachable`, every `/api/ask` ended `stream_cut`). Root cause (found by the controller with a probe under `wrangler dev --remote`): Workers throw `Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.` The provider was reachable all along; the redacted error text (by design) hid the real message.
- Why it was missed: 133 unit tests stubbed `fetch`, so the runtime rejection of the option was never exercised; and the local test workerd (1.20260310.1) does not know the flag at all ("No such compatibility flag"), so the flag cannot be added to `wrangler.test.jsonc`.
- Fix: `"compatibility_flags": ["fetch_redirect_error"]` at the top level of `worker/wrangler.jsonc` (inherited by `env.staging`), kept `redirect: "error"` so the API key never follows a redirect; `test/config.test.ts` asserts the flag stays in the deploy config and that `llm.ts` and `diag.ts` still use `redirect: "error"` (mutation checked: removing the flag turns the test red).
- Next time: smoke-test every outbound `fetch` option on the real runtime (`wrangler dev --remote` or a staging diag call) before relying on it; when an error message is deliberately redacted, make sure one place (a diag endpoint) can still surface a non-secret reason such as the exception name.

## 2026-12-02 WARNING: M1 CPU acceptance missed on staging (median 11 ms, target < 10 ms)

- What happened: after the redirect fix, `scripts/measure-cpu.sh <base> 30` gave cpuTime min 7, median 11, p90 21, max 30 ms, 21 of 30 requests over 10 ms (30/30 returned 200 with full streamed answers). Before the fix, the retrieval-only requests (LLM failing) measured median 9, p90 14, max 17, so the earlier "PASS" was a false comfort exactly as warned.
- What was not done: no optimisation (the brief says to stop and report). Where the CPU goes is unprofiled.
- Next time: measure the full path before claiming CPU headroom; before optimising, split CPU by step. Integer cpuTime means medians near the limit are coarse.

## 2026-12-02 SUCCESS: first dev smoke on staging with a real provider (smoke, not eval)

- What happened: all 24 dev questions ran with no errors and no truncation. Cited pages met gold on 15/18 in-scope questions (reasoning 3/6; q19, q21 wrong pages, q33 abstained) and all 6 out-of-scope questions abstained. Median wall time 4.4 s but a tail up to 76 s (8 of 24 above 20 s) from the provider.
- Why it matters: retrieval plus citation validation works end to end on the real corpus; reasoning questions are the weak spot; the latency tail needs a look before any user-facing use.
- Next time: record the latency tail in the M2 eval and consider a Worker-side first-token timeout if it persists.

## 2026-12-02 WARNING: per-phase ask diagnostics are wall time, not CPU

- What happened: added `performance.now()` timings around retrieval, LLM streaming and citation finalization to help distinguish latency sources without recording user content.
- Why it matters: these spans include time waiting on Workers AI, Vectorize, D1 and the external LLM; they cannot explain which phase consumed the Workers CPU budget. Only `cpuTime` from the Worker runtime/tail measures that budget.
- Next time: use the new phase timings to investigate end-to-end latency; profile CPU with supported runtime instrumentation or controlled A/B measurements before claiming a CPU bottleneck.

## 2026-12-02 SUCCESS: per-step CPU profile via cumulative diag steps

- What happened: `performance.now()` cannot show CPU in Workers (it advances only on I/O), so a staging-only `/api/diag/cpu?step=` runs the pipeline cut at noop, embed, vec, d1, rerank and the tail `cpuTime` differences give per-step CPU. Means: 0.24, 1.07, 2.27, 3.77, 6.14 ms. Rerank is the largest step (+2.4 ms); retrieval is about 6 ms of the 11 ms full-ask median.
- Why it matters: the other ~5 ms is in the ask path itself (SSE, prompt, LLM fetch and stream), which these steps do not cover.
- Next time: add an `llm` step (or a retrieval-free ask) to split that remainder before optimising; interleave steps round-robin and compare means because cpuTime is an integer.

## 2026-12-02 WARNING: ask overhead profile shows several roughly equal 2.5-3 ms slices, two unexplained

- What happened: cumulative probe steps (20 rounds) gave means retrieve 8.42, prompt 10.90, llm 13.40, ask 16.25 ms. Each slice is about 2.5-3 ms: real `retrieval.ts` vs inline calls (+3.0, unexpected), `buildMessages` (+2.5, unexpected for string work), outbound LLM stream (+2.5), SSE wrapper (+2.85).
- Why it matters: no single cause explains the miss; three small fixed costs plus retrieval add up. Because each step re-runs the previous ones, drift and noise accumulate, so single slices are not trustworthy.
- Next time: before optimising, measure the suspicious slices in isolation (a step that only runs `buildMessages` on canned passages; a step that runs the old inline code and `retrieve()` back to back in one request) and use 30+ rounds.

## 2026-12-02 WARNING: cumulative CPU probes in one loop gave false slices; isolate before concluding

- What happened: the first full-loop profile (retrieve, prompt, llm, ask interleaved) reported `retrieval.ts` +3 ms and `buildMessages` +2.5 ms. Isolated runs showed both are noise (`buildMessages` about 0.03 ms per call, `retrieval.ts` about 0.5 ms over inline). Re-running only retrieve, llm and ask gave retrieve 4.63, llm 9.44, ask 12.50 ms, consistent with the real ask median of 11 ms.
- Why: cpuTime is an integer ms, each step re-runs the previous ones, and steps share an isolate, so the LLM steps seem to inflate the steps that follow (a hypothesis, not proven).
- Next time: profile cheap steps and expensive/IO-heavy steps in separate runs, check any surprising slice with an isolated probe (repeat the call 1x and 50x), and never record a slice as a finding from one cumulative run.

## 2026-12-02 SUCCESS: CPU of /api/ask located

- Retrieval about 4.6 ms, LLM call and stream parsing about 4.8 ms (largest), SSE layer about 3 ms, total median 11 ms. The miss against the 10 ms target is spread over three parts, so one fix will not be enough.

## 2026-12-02 SUCCESS: LLM + SSE CPU is mostly per-subrequest runtime cost, not JS work

- What happened: isolated probes show the SSE layer costs about 0.6 ms fixed plus 0.01 ms per event, logging 0.1-0.2 ms, `buildMessages` 0.03 ms, and a plain LLM `fetch` 1.84 ms; embed, Vectorize, D1, rerank each cost about 0.8-1.7 ms. About 3 ms between the `llm` and `ask` probes stays unexplained.
- Why it matters: micro-optimising the stream parser or token events would save under 1 ms and was not done. The levers are fewer subrequests (chunk text in Vectorize metadata instead of a D1 lookup, a smaller or skipped rerank) or a higher CPU budget.
- Next time: probe the cheap candidates in isolation before writing optimisation code; a CPU target near the per-subrequest floor needs a design change, not tuning.

## 2026-12-02 FAILURE: leaked `wrangler tail` processes made the CPU scripts fail with "tail never connected"

- What happened: each time a measurement was cut by a shell timeout, its background `wrangler tail` kept running (12 were found, up to 2 hours old). Cloudflare allows only a limited number of tail sessions per Worker, so later `measure-cpu.sh` runs failed to connect or captured only part of the events (28 of 60 in the last run).
- Next time: before a measurement run `pgrep -f "wrangler tail"` and kill leftovers; give scripts a `trap` that kills the tail on every exit (the script does, but a timeout kill of the parent skips it), run long measurements with `run_in_background` instead of a foreground `timeout`, and treat "events < requests" as a sampling problem, not a result.

## 2026-12-02 WARNING: Workers AI embedding call returned HTTP 400 once, then worked

- What happened: `ka-ingest` failed with `embedding request failed with HTTP status 400` on the first try; the identical command succeeded a minute later, and direct calls with the same payload size also worked. Cause not found; the error text hides the response body on purpose.
- Next time: retry once before debugging; if it recurs, add the Cloudflare error `code` (never the token) to the error message.

## 2026-12-02 WARNING: M1 CPU target missed; D1 removal and rerank cut did not move the median

- What happened: storing chunk text in Vectorize metadata (no D1 call) and cutting rerank input to 1500 characters left the median at 12-13.5 ms (60-request run, only 28 tail events captured) versus 11 ms before; the 100-request run before the change had median 11 and 100 outcomes `ok`. Probes had suggested payload size mattered, but the isolated probe differences (about 0.7 ms) were inside the noise.
- Why it matters: CPU is about 1-2 ms per subrequest, so the Free 10 ms line is only reachable by removing subrequests (for example the rerank). No request ended `exceededCpu` in 160 sequential requests, but Cloudflare says consistent overuse is terminated.
- Next time: measure under concurrent load and with 100+ captured events before claiming either a pass or a failure; decide the acceptance rule with the owner instead of changing it silently.

## 2026-12-02 SUCCESS: answer latency tail gone in the last smoke

- Median wall time 3.2 s and max 6.6 s on 24 dev questions (before: 4.4 s and 76 s). Likely provider-side variation rather than a Worker change; one run only.

## 2026-12-02 SUCCESS: load test and real usage confirm the Free-tier setup holds for short bursts

- 128 concurrent requests (concurrency 8 and 20): no Workers CPU kill, only 3 `http_429` from the LLM provider at concurrency 20. Real analytics: 4,309 of 10,000 neurons and 1.5M of 30M queried dimensions used on a day with about 900 reranks of testing.
- Next time: put a concurrency cap and a daily quota in front of the LLM before any public link; measure `exceededCpu` over a longer, sustained load; check the account plan with a token that can read subscriptions.

## 2026-12-02 WARNING: `pkill -f "wrangler tail"` matched the shell running it

- What happened: the pattern also matched the command line of the tool shell, which killed the shell (exit 144). Use `pkill -f "[w]rangler tail"` or kill by PID.

## 2026-12-02 SUCCESS: skipping the reranker is the only change that moved CPU

- What happened: `RERANK=off` gave median 10 ms, p90 15 ms and 42% of requests over 10 ms (was 54-61%), dev smoke unchanged at 16/18 in scope and 6/6 abstain, median wall time 2.5 s. D1 removal and shorter rerank text had not moved the median; removing the rerank subrequest did.
- Caveat: 24 questions cannot detect a quality loss; docs-qa showed a large one for a configuration without the reranker. The default is provisional until the M2 eval. With the reranker off `ABSTAIN_MIN_SCORE` is inert.
- Next time: keep optional pipeline stages behind a config switch so they can be A/B tested on the real runtime and on the eval set, and record which metric each switch was judged on.

## 2026-12-02 WARNING: the Free plan could not be verified through the API

- What happened: the wrangler OAuth token cannot read subscriptions or billing (Authentication error), so "0 USD" is supported only by usage analytics (4,309 neurons, 1.5M queried dimensions) and by the documented fact that Free plans stop at their limits.
- Next time: ask the owner to confirm the plan in the dashboard (Billing / Subscriptions) or create a token with the Billing Read permission; do not state "verified free" before that.

## 2026-12-03 FAILURE: an interrupted A/B script left staging in the experiment configuration

- What happened: the script switched staging with `wrangler deploy --var RERANK:on` and restored the committed config only at its last line; the session ended first, so staging ran `RERANK=on` until it was noticed. Its result files were also lost.
- Next time: restore with `trap ... EXIT` at the top of any script that changes a deployed setting, write results into a durable directory, and check `wrangler versions view <latest>` after any interrupted experiment.

## 2026-12-03 SUCCESS: D1 quotas on /api/ask, verified live

- One D1 batch (one subrequest) counts per-IP minute, per-IP day and global day limits, and a call rejected earlier does not consume later budgets. CPU median stayed 8-9 ms in two runs.
- Next time: verify rate limits on the deployed runtime with a temporary low limit and a trap that restores the committed config.

## 2026-12-03 FAILURE: `measure-cpu.sh` leaked the `wrangler tail` node child, and `pkill -f` killed the tool shell twice

- What happened: killing the `npx` pid left the node child tailing forever (this was the source of the earlier "tail never connected"). `pkill -f "[w]rangler tail"` still matched the shell when the same command contained that text in a heredoc.
- Fix: run the tail under `setsid` and kill the process group; verified no leftover after a run. To clean up by hand, select PIDs with `ps ... | awk` on the executable name.

## 2026-12-03 SUCCESS: Gemini Flash-Lite is a fast LLM candidate, with Free-tier strings

- `gemini-3.5-flash-lite` answered a RAG-sized synthetic prompt in about 1 s total from the local machine, but the Free tier stops at 15 requests per minute and its terms allow using unpaid input for product improvement and human review.
- Next time: benchmark a candidate from the Worker itself before switching, keep the old provider as fallback on 429/503, send only openly licensed text to free tiers, and never overwrite a Worker secret whose old value is not saved somewhere.

## 2026-12-03 FAILURE: Gemini returned HTTP 400 for every call executed in Hong Kong

- What happened: a third of public-corpus questions fell back; tail logs showed all of them ran in the HKG colo, none in SIN. Setting `placement.region` to `gcp:asia-southeast1` removed all fallbacks.
- Next time: when an external API fails intermittently from a Worker, group failures by `request.cf.colo` first; keep a fallback provider, since placement is a hint.

## 2026-12-03 SUCCESS: provider chain with a per-corpus guard

- Gemini answers openly licensed text in about 1.2 s of streaming; the copyrighted evaluation corpus is blocked from it in code, and the old provider remains the last fallback without its secrets being overwritten.

## 2026-12-03 WARNING: whole-branch review found guarantees that rested on naming

- What happened: an independent review before merge found that answering from vector metadata made stale vectors citable, that the licence guard depended only on the namespace name `corpus` (which the spec also used for the public corpus), that a production deploy would default to the copyrighted book, and that IPv6 rotation bypassed per-IP quotas. All four were fixed with tests.
- Next time: when a data path stops consulting the source of truth, add the deletion path in the same change; put licence guarantees on the data and make the safe value the default.

## 2026-12-03 FAILURE: a returned spy from `beforeEach` ran as the teardown hook

- `beforeEach(() => vi.spyOn(...))` returns the spy, which vitest then calls after each test, here the real `fetch` with no URL. Use a block body.

## 2026-12-03 FAILURE: Python `urllib` default User-Agent hit Cloudflare WAF 403

- What happened: `eval/kaeval/client.py` got HTTP 403 on all 24 dev questions when using Python `urllib`'s default `Python-urllib/3.12` `User-Agent`.
- Fix: send an explicit `User-Agent: knowledge-assistant-eval/0.1` header. Next time: verify HTTP status in the eval runner before assuming Worker-side issues.

## 2026-12-03 WARNING: altering `documents` columns broke `ka-ingest` positional inserts

- What happened: adding `expires_at` directly to `documents` broke existing 7-column `INSERT INTO documents VALUES (...)` statements generated by `ka-ingest` (`d1.sql`) and existing tests.
- Fix: moved expiry into a separate `document_expiry(doc_id, namespace, expires_at)` table (`0003_sessions_and_docs.sql`). Next time: keep core ingest tables append-safe by extending via sidecar tables.

## 2026-12-03 FAILURE: Vectorize eventual consistency hid freshly uploaded session PDFs

- What happened: live production testing showed that querying a session-uploaded document 3 seconds after `/api/docs/upload` returned 0 Vectorize matches (`ABSTAIN`), because Vectorize indexing lags mutations by ~10–60 s.
- Fix: in `worker/src/retrieval.ts`, when querying `sess:` namespaces returns 0 Vectorize hits in `v2a` mode, fall back immediately to D1 FTS5 (`chunks_fts`) and chunk order. Verified live: querying 0 s after upload cites `[1]` accurately.

## 2026-12-03 SUCCESS: `ka-wasm` client-side PDF parsing with `lopdf`

- Gating `pdf-extract` behind an optional Cargo feature in `ka-pdf` and adding `getrandom` `wasm_js` in `.cargo/config.toml` + `ka-wasm` compiled `lopdf` cleanly to `wasm32-unknown-unknown` (`ka_wasm_bg.wasm` 1.9 MB raw / 774.5 KiB gzipped via `wasm-opt -Oz`; 811.26 KiB gzipped in `ui/dist`). Raw user PDFs never leave the browser.

## 2026-12-03 WARNING: Multi-step agent Worker CPU exceeds 10 ms on single `/api/chat` turns

- Measured on live production (`wrangler tail`): mixed traffic median is 5 ms (`outcomes: ok`), `/api/ask` staging median is 13 ms (p90 22 ms, max 27 ms), and multi-step `/api/chat` agent calls measure 15–31 ms CPU due to 5–7 subrequests (`quota`, `chatWithTools`, `embed`, `VEC.query`, `stream`/`chatWithTools`, `waitUntil` trace/history). All requests succeeded (`0` `exceededCpu` kills), and `chat.ts` skips D1 session-doc/history queries when `scope === "public"` on new conversations, but sustained heavy agent load on Workers Free still warrants monitoring or Workers Paid if traffic grows.


## 2026-12-03 FAILURE: Live Modal GPU cold start hit 502 (133.77 s) and Mobile 390×844 clipped the Send button

- What happened: Full Dev/Tester + End-User browser QA against production surfaced two user-facing gaps missed by desktop/API smoke tests: (1) first `/api/invoice` call while Modal L4 GPU was scaled to zero returned HTTP `502` after `133.77 s`, whereas a follow-up warm call succeeded in `19.70 s` (`latency_ms: 3209`); (2) at `390×844` mobile viewport, `.composer-row input[type="text"]` without `min-width: 0` inside `.chat-panel { overflow: hidden }` pushed `"Gửi"` off-screen (`x=368..425px`), `.sidebar` buried the chat below the fold, `.messages` did not auto-scroll, and `**bold**` Markdown rendered raw asterisks.
- Fix (`db823df3`): Added `GET /api/invoice/status` Service Binding ping on invoice attach, cold-start user notice + 1x auto-retry on `502`/`504`, wrapped mobile composer rows with `min-width: 0`, put `.chat-panel` first on `<= 980px`, added auto-scroll + `<strong>`/`<code>` + citation rendering + source document titles + `"Cuộc trò chuyện mới"`. Verified live on both `1440×900` and `390×844` with `0` console errors.
- Next time: Always run real-browser QA at both desktop (`1440×900`) and mobile (`390×844`) viewports and test cold-start GPU paths end-to-end before calling a feature finished.

## 2026-12-03 SUCCESS: End-User UI/UX polish pass (removing dev/portfolio jargon from FE)

- What happened: Reviewing the initial live demo showed portfolio/infra terms (`ka-wasm`, `Cloudflare Workers Free`, `RAG`, `search_documents`, and the `"Giám sát & Số liệu"` ops modal) surfaced directly to end users.
- Fix (`263faa5a`): Replaced UI strings with natural Vietnamese, mapped tool pills to user-friendly labels (`Đã tra cứu tài liệu`, `Đã đọc dữ liệu hoá đơn`, `Đã tính toán`), gated the Ops modal behind `?admin=1` / `?debug=1`, added copy-to-clipboard, typing dots, citation excerpt cleanup, and a cohesive Slate/Blue design system. Verified live on Desktop (`1440×900`) and Mobile (`390×844`) with 0 console errors.

## 2026-12-03 SUCCESS: Editorial UI/UX redesign and CSS cascade lesson

- What happened: Even after stripping dev jargon, the boxed 3-column layout felt cramped and button labels (`Cuộc trò chuyện mới`) forced the mobile title to wrap onto 3 lines, while `.btn-ghost { display: inline-flex }` defined later in `styles.css` accidentally overrode `.drawer-toggle { display: none }` on Desktop.
- Fix (`aa64abe3`): Redesigned `ui/src` into a spacious 2->3 pane editorial layout (`Be Vietnam Pro`, welcome prompt cards, block Markdown `<ol>`/`<ul>`/`<li>`/`<h4>`, contextual collapsible `SourcesPanel`, unified `<textarea>` composer, mobile slide-over drawers, `+ Mới` mobile label, `.topbar .drawer-toggle` specificity, and hiding `.msg-actions` until streaming finishes). Verified live on `390×844` and `1440×900` with `0` console errors.

## 2026-12-03 FAILURE: Closing `SourcesPanel` via `×` wrapped the panel into CSS Grid Row 2 on Desktop

- What happened: Reviewing keyframe `kf-rag.png` from the live walkthrough showed that clicking `×` (`Đóng nguồn trích dẫn`) on Desktop removed `.has-sources` (switching `.workspace` from 3 columns back to 2), while `if (!open && sources.length === 0) return null;` kept `SourcesPanel` mounted whenever `sources.length > 0`. CSS Grid wrapped that 3rd child onto Row 2 beneath `.sidebar`, compressing the center chat pane vertically.
- Fix (`d6b01dbd`): Kept `SourcesPanel` unmounted when `!open` on Desktop (`window.innerWidth > 980`) and added `@media (min-width: 981px) { .sources-panel:not(.open) { display: none; } }`, plus a close/re-open regression test in `ui/test/App.test.tsx`. Also note `section-heading` uses `text-transform: uppercase`, so Playwright assertions should read `textContent` rather than `innerText` when matching original Vietnamese casing.

## 2026-12-03 SUCCESS: True agent token streaming, F5 sessionStorage restore, and invoice preview card

- What happened: Even with `sources` and tool pills working cleanly, end-user UX still waited until the entire non-streaming step completed before any text appeared, `F5` lost conversation state in the UI, and attaching an invoice showed only a plain filename pill.
- Fix (`9b208db3`): Added SSE tool-call accumulation and incremental token emission inside `chatWithTools` / `chatWithToolsChain` (emitting `sources` right before the first answer token and falling back cleanly to JSON if non-SSE), added `ka_chat_state_v1` `sessionStorage` restore across `F5` (cleared on `"Cuộc trò chuyện mới"`), and added a live `.invoice-preview-card` with object-URL thumbnail, shimmer loading bar, and supplier/total summary.
- Verified: Live Staging SSE confirmed `104` token events (`firstTokenMs=4115 -> doneMs=5995`) on Gemini and `30` token events (`firstTokenMs=4176 -> doneMs=4736`) on fallback `jpt/gpt-5.6-luna`; Production Playwright confirmed `F5` restore/clear and real `receipt-05.png` thumbnail preview with `0` console errors. Also note: `docs.ts` validates raw `docId` as `/^[a-f0-9]{16,64}$/` and scopes stored IDs as `${sessionId.slice(0, 12)}-${rawDocId}`, while only Production binds `ASSETS` (Staging serves API only).
