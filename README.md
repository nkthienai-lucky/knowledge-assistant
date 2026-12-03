# knowledge-assistant

Stage 5 capstone: a retrieval-augmented knowledge assistant over uploaded PDF documents, with citations back to the source page. Ingestion and chunking are written in Rust (a Cargo workspace under `crates/`); the edge query path is TypeScript, because the Workers Free CPU limit (10 ms) ruled out a Rust/WASM request path (see `LESSONS.md`).

The design is in `AI-Engineer-Roadmap/docs/superpowers/specs/2026-12-02-capstone-stage-5-design.md`. That spec is a local-only document (the `docs/superpowers/` path is untracked and not pushed), so the link will not resolve on a clone.

Current crates: `ka-chunk` (page-aware word-window chunker), `ka-pdf` (per-page PDF text extraction with lopdf or pdf-extract, scanned-PDF and Vietnamese-diacritics quality checks), `ka-ingest` (CLI: PDF to Vectorize NDJSON and D1 SQL).

`ka-ingest` (CLI) turns a PDF into Vectorize and D1 artifacts:

```bash
# offline check, no network: writes chunks.jsonl and d1.sql
cargo run --release -p ka-ingest -- --pdf book.pdf --namespace corpus \
  --title "My Book" --source local --license "see source" --out out/ --dry-run

# real run: embeds with Workers AI, writes vectors.ndjson and d1.sql
export CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=...   # never commit these
cargo run --release -p ka-ingest -- --pdf book.pdf --namespace corpus \
  --title "My Book" --source local --license "see source" --out out/

# load into Cloudflare (resources ka-<env>-vec and ka-<env>-db must exist)
scripts/load-corpus.sh staging out/
```

It refuses PDFs without a text layer (scanned) and prints `doc_id`, pages, empty pages and chunk count. The D1 schema is `worker/migrations/0001_init.sql`.

Each vector's metadata carries `doc_id`, the page range and the chunk `text` (left out when the text exceeds 9 KiB, because Vectorize allows 10 KiB of metadata per vector). The Worker reads the text from the match, so the answer path makes no D1 call; ids without text (older vectors, FTS-only hits in V2b) still fall back to D1. After upgrading, re-run `ka-ingest` and `scripts/load-corpus.sh` so existing vectors get the text. Only the first 1500 characters of each chunk go to the reranker (it reads about 512 tokens), which saves CPU and Workers AI neurons; the prompt still uses the full chunk.

The public demo corpus (two Vietnamese CC BY 4.0 PDFs, with source, licence, SHA-256 and dry-run results) is listed in [`corpus/README.md`](corpus/README.md). It is not loaded into production in M1.

## Worker (TypeScript, `worker/`)

The edge request path: `GET /api/health` (open), `POST /api/ask` (streaming RAG answer) and `GET /api/diag/llm` (staging only). A staging bearer token (`STAGING_TOKEN`) is required on every `/api/*` route except health (401 before 404). Secrets are never in `wrangler.jsonc`; copy `worker/.dev.vars.example` to `worker/.dev.vars` (gitignored) for local dev.

### `POST /api/ask`

Request: `{"question": string, "mode"?: "v2a" | "v2b", "corpus"?: "corpus" | "public"}` (see "LLM providers and corpora") (JSON, body at most 8192 bytes, question 1-1000 characters after trimming, `mode` defaults to `RETRIEVAL_MODE`). Anything else gets `400 {"error":"invalid_question"}`.

Response: `200 text/event-stream; charset=utf-8`, `Cache-Control: no-cache`. Each event is `event: <name>\ndata: <json>\n\n`, in this order:

| event | data | notes |
|---|---|---|
| `sources` | `[{"n","chunkId","docId","pageStart","pageEnd","excerpt"}]` | once; `n` is the `[n]` the model cites; `excerpt` at most 300 UTF-16 units |
| `token` | `{"t": string}` | zero or more model text pieces |
| `ping` | `{}` | after every 15 s without another event (keeps proxies open) |
| `done` | `{"abstained", "cited": number[], "answer", "truncated"?: true}` | last event on success |
| `error` | `{"code": string}` | last event on failure; then the stream closes |

- `done` is authoritative. Tokens are streamed before the citations are checked, so a UI must replace the streamed text with `done.answer`: when `abstained` is true, `answer` is the fixed abstain sentence (`ABSTAIN` in `src/prompt.ts`) even if other tokens were shown; `cited` is `[]` then.
- No passages, or a best rerank score below `ABSTAIN_MIN_SCORE`: the LLM is not called; the stream is `sources: []` then `done` with `abstained: true`.
- `truncated: true` means the model stopped at `max_tokens` (`finish_reason: "length"`).
- Error codes: `llm_not_configured` (an `LLM_*` secret is missing; which one is never said), `retrieval_failed` (Workers AI, Vectorize or D1 failed), `timeout` (no LLM byte for 30 s, 10 s for Gemini; only the last provider tried reports), `http_<status>` (LLM HTTP error), `stream_cut` (LLM stream broke, malformed, error frame, transport failure or redirect), `internal` (anything else, including a non-numeric `ABSTAIN_MIN_SCORE`). Events and logs carry only the code.
- If the client disconnects, the LLM request is aborted and the ping timer cleared.
- Each completed server-side ask logs one JSON diagnostic record (`console.info`) with `mode`, `corpus`, `model`, wall-clock `totalMs`, `passageCount`, `outcome`, and available phase durations (`retrieveMs`, `llmStreamMs`, `finalizeMs`). It contains no question, answer, passage text, provider URL or secret. These are wall-clock timings for latency investigation, not per-phase Workers CPU measurements; CPU acceptance is still evaluated from `wrangler tail` `cpuTime`.

### `GET /api/diag/llm`

Staging only (`ENVIRONMENT=staging`, else 404). Sends one non-streaming chat completion with a single `get_time` tool and returns `{"reachable", "toolCallOk", "latencyMs", "error"?}`. `toolCallOk` is true only if `choices[0].message.tool_calls[0].function.name` is `get_time`. `error` codes: `llm_not_configured`, `timeout` (30 s), `unreachable`, `http_<status>` (then `reachable` is true), `invalid_response`. The provider's body is never returned.

```bash
cd worker
npm install
npm test            # vitest-pool-workers, local D1 with migrations applied, no network needed
npx tsc --noEmit
npx wrangler deploy --dry-run --env staging --outdir /tmp/ka-dry   # bundle check only
```

Tests use `wrangler.test.jsonc` (no `AI` binding, so no remote session); `wrangler.jsonc` is the deploy config, with `env.staging` (real staging D1 id, Vectorize `ka-staging-vec`; the Worker is deployed at `https://knowledge-assistant-staging.khackho01125.workers.dev`, see `STATUS.md` for redeploy, corpus reload, `scripts/measure-cpu.sh` and `scripts/smoke-dev.mjs`).

## Reranker switch

`RERANK` (plain var, not a secret): `off` skips the Workers AI reranker; any other value or no value keeps it. Staging runs `off` (see `STATUS.md`: about 1-3 ms less CPU, same dev-smoke quality, provisional until the M2 eval). With it off, passage `score` is `1/(rank+1)` and `ABSTAIN_MIN_SCORE` has no practical effect.

## Quotas on `/api/ask`

Counted in D1 (table `usage`, migration `0002_usage.sql`) after the body is validated and before any AI work: per IP per minute (`ASK_PER_MINUTE`, default 6), per IP per UTC day (`ASK_PER_IP_DAY`, default 50) and all IPs per UTC day (`ASK_PER_DAY`, default 800, chosen to stay inside the Vectorize Free allocation). A refused call gets `429` with `{"error":"rate_limited"|"ip_daily_limit"|"daily_limit"}` and `Retry-After`; if the counters cannot be written the route fails closed with `503 {"error":"quota_unavailable"}`. Only a salted SHA-256 prefix of the IP is stored. Staging sets high per-IP limits so the measurement scripts work; a public environment should leave them unset. Apply the migration before deploying: `npx wrangler d1 migrations apply ka-<env>-db --env <env> --remote`.

## LLM providers and corpora

`ALLOWED_CORPORA` (default `public`) lists what an environment may search; a request for another corpus gets `400`. `DEFAULT_CORPUS` must be one of them. Gemini additionally requires every retrieved passage to be marked `open_license` by `ka-ingest` (licences `CC0-1.0`, `CC-BY-4.0`, `CC-BY-SA-4.0`, `public-domain`; re-ingest documents loaded before 2026-12-03). `scripts/load-corpus.sh` deletes the vectors of chunks that disappeared in a re-ingest.

The `/api/ask` body may carry `"corpus": "corpus" | "public"` (default `DEFAULT_CORPUS`, else `corpus`). Providers are tried in order and a failure before the first token moves on: the Gemini models in `GEMINI_MODELS` (default `gemini-3.5-flash-lite,gemini-3.1-flash-lite`, only with the `GEMINI_API_KEY` secret and only for corpora in `GEMINI_CORPORA`, default `public`), then the OpenAI-compatible provider from `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`. Gemini's Free tier terms allow Google to use and review the data: put only openly licensed text in `GEMINI_CORPORA` and tell users. Free limits seen on 2026-12-03: 15 requests/minute and 500/day per Flash-Lite model. Gemini rejects calls from some Cloudflare locations (Hong Kong), so `wrangler.jsonc` places staging near Singapore.
