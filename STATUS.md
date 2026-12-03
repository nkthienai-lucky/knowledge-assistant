# STATUS

Date: 2026-12-03 (see `git log -1` for latest commit)

## State: Production live on Cloudflare Workers Free (M1–M4 implemented and verified)

- **Production URL:** https://knowledge-assistant.khackho01125.workers.dev (Version ID `9b208db3-77c3-46c7-8ae2-77b1ee93be4c`, `placement: gcp:asia-southeast1`, cron `0 */6 * * *`)
- **Staging URL:** https://knowledge-assistant-staging.khackho01125.workers.dev (Version ID `d87ea2be-a5a3-4dab-9800-86c053e88dee`)
- **Cloudflare resources (production):**
  - D1 `ka-prod-db` (`269a5855-377c-4e20-b859-1913cd39deb1`, APAC), migrations `0001`–`0004` applied.
  - Vectorize `ka-prod-vec` (1024 dims, cosine), `108` vectors loaded from the two CC BY 4.0 Vietnamese PDFs (`corpus/README.md`, namespace `public`, `open_license: true`).
  - Service binding `VISION` -> `vision-assistant-demo` (`POST /v1/internal/analyze`, `INTERNAL_SERVICE_TOKEN` / `VISION_INTERNAL_TOKEN` set).
  - Secrets set on production (never recorded): `SESSION_SECRET`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `GEMINI_API_KEY`, `VISION_INTERNAL_TOKEN`. `ALLOWED_CORPORA` is unset (`public` only).
- **Cloudflare resources (staging):**
  - D1 `ka-staging-db` (`76d79221-b289-4af0-93ec-0ec3e2a8a1b6`), migrations `0001`–`0004` applied; Vectorize `ka-staging-vec` (361 vectors: 253 book eval + 108 public).

## Artifact Sizes

- Worker bundle (`wrangler deploy --env production`): `90.92 KiB` raw / `22.65 KiB` gzip (Workers Free limit: 3 MiB), startup `1 ms`.
- Client PDF parser (`ui/src/wasm/ka_wasm_bg.wasm`, after `wasm-opt -Oz`): `1.9 MB` raw / `793,051` bytes (`774.5 KiB`) gzip; Vite bundle `dist/assets/ka_wasm_bg-*.wasm`: `1,888.29 kB` (`811.26 kB` gzip).
- UI JS (`dist/assets/index-*.js`): `253.46 kB` (`79.55 kB` gzip); CSS `16.00 kB` (`3.94 kB` gzip); HTML `0.70 kB`.

## Evaluation Results (M2a Dev & M4 Held-Out)

Dataset: `docs-qa/eval/protocol-v2` (book corpus, SHA-256 verified against `eval/book/SHA256SUMS`; `Recall@5` uses exact Docling `gold_spans`, while `Cited Page Hit` checks cited page overlap with `gold_pages`):

| Run | Split | Rerank | Recall@5 (n) | MRR (n) | Cited Page Hit | False Refusal | Refusal Acc (n) | Wall p50/p95 | Errors |
|---|---|---|---|---|---|---|---|---|---|
| `book-rerank-off` | dev (24) | off | 0.389 (18) | 0.333 (18) | 0.889 (16/18) | 0/18 (0.000) | 6/6 (1.000) | 2.73 / 4.09 s | 0 |
| `book-rerank-on` | dev (24) | on | 0.389 (18) | 0.361 (18) | 0.833 (15/18) | 0/18 (0.000) | 5/6 (0.833) | 3.67 / 4.62 s | 0 |
| `book-held-out-rerank-off` | held_out (20, 1x) | off | 0.278 (18) | 0.222 (18) | 0.833 (15/18) | 0/18 (0.000) | 2/2 (1.000) | 3.42 / 4.82 s | 0 |

Decision: `RERANK=off` locked for production and staging (`Cited Page Hit` 16/18 vs 15/18, `Refusal Acc` 6/6 vs 5/6, ~0.94 s faster p50, saves 1 Workers AI subrequest).

## Live Production Verification & CPU / Load Measurements (2026-12-03)

- **Production endpoint checks (`https://knowledge-assistant.khackho01125.workers.dev`):**
  - `GET /api/health` -> `200 {"status":"ok"}`; `GET /` -> `200` React UI HTML; `GET /api/diag/llm` -> `404` (disabled in production).
  - `POST /api/session` -> `200` signed `ka_sid` cookie (`HttpOnly; Secure; SameSite=Lax`); `GET /api/docs` -> `200` listing 2 CC BY 4.0 public documents.
  - `POST /api/docs/upload` -> immediate (0 s delay) `POST /api/chat` (`scope: "session"`) retrieved via D1 FTS5 fallback and cited `[1]` (`KA-PROD-98765`, 9.08 s). Session B cannot list (`GET /api/docs`) or delete (`DELETE -> 404`) Session A's document; Session A `DELETE -> 200`.
  - `POST /api/chat`: public RAG (6.12–8.88 s, cited `[1, 3]` / `[1, 5]`), calculator tool (`calculate`, 2.74 s), out-of-scope (`abstained: true`, 4.73 s).
  - Rate limit (`ASK_PER_MINUTE=6`): 6th request in minute -> `200`, 7th -> `429 {"error":"rate_limited"}`.
  - `POST /api/feedback` -> `201`; `GET /api/stats` -> `200` (`requests24h: 10`, `p50Ms: 3895`, `p95Ms: 8668`, `errorRate: 0`, `publicDocs: 2`, `feedbackUp: 1`).
- **CPU & load:**
  - Mixed production `wrangler tail` (13 events): `cpuTime` min `1`, **median `5 ms`**, p90 `18`, max `31 ms`, outcomes all `ok`. Note: isolated multi-step `/api/chat` agent turns took `15–31 ms` CPU.
  - Staging `/api/ask` (`scripts/measure-cpu.sh ... 30` on `d9a36d62` / `2c3c993f`): 30/30 HTTP 200, 30 tail events, `cpuTime` min `6`, **median `13 ms`**, p90 `22`, max `27 ms`, outcomes `{"ok": 30}` (above the 10 ms Free median target; 0 `exceededCpu` kills).
  - Concurrent load (`scripts/load-test.mjs ... 20 10` on staging): 24/24 (prior run) and 20/20 HTTP `200`, 20 `done`, 0 errors, wall `9,024 ms`, `p50 3,094 ms`, `p95 6,948 ms`, `max 6,948 ms`.
  - Editorial UI/UX redesign & 7-step live walkthrough (`d6b01dbd`): loaded `Be Vietnam Pro` typography, moved privacy notice into a compact sidebar footer card, replaced boxed chat bubbles with borderless editorial turns + block Markdown (`h4`/`ul`/`ol`/`li`/`strong`) + contextual collapsible citations rail (`has-sources`), added 3 welcome prompt cards and unified floating `<textarea>` composer, added mobile slide-over drawers + single-line `+ Mới` header on `<= 980px`, and fixed `SourcesPanel` close-button CSS grid wrapping on Desktop. Verified live across all 7 end-user steps (`Q1 8.26s`, `Q2 9.90s`, out-of-scope `0.90s`, scanned PDF blocked `0.84s`, private PDF upload `1.87s` + scoped Q&A `6.89s`, invoice OCR `33.02s` + VAT chain `7.26s`, Mobile calc `3.41s`, `0` console errors, `0` horizontal overflow).

  - Final UX polish (`9b208db3` prod / `d87ea2be` staging): added true incremental SSE token & tool-call streaming in `chatWithTools` (`llm.ts`, `llm-chain.ts`, `agent.ts`), `F5` sessionStorage chat/citations restore (`App.tsx`), and composer invoice thumbnail + extracted summary card (`ChatPanel.tsx`). Verified live on Staging SSE (`/api/chat` Gemini `firstTokenMs=4115ms -> doneMs=5995ms` across `104` token events; fallback `jpt/gpt-5.6-luna` `firstTokenMs=4176ms -> doneMs=4736ms` across `30` token events) and on Production Playwright (`F5` restore/clear pass, real `receipt-05.png` `.invoice-preview-card` thumbnail + `CỬA HÀNG TRÁI CÂY VƯỜN NHÀ · 599.500 VND · 2026-02-07`, `0` console errors, `0` horizontal overflow).

## Verified Test Suites

- Rust workspace (`cargo test --workspace`, `clippy -D warnings`, `cargo fmt --check`): **45 passed**, 1 ignored (`real_book`).
- Worker (`cd worker && npm test && npx tsc --noEmit`): **188 passed** (20 files), clean typecheck.
- Web UI (`cd ui && npm test && npm run build`): **2 passed**, clean Vite production build (`1.06 s`).
- Eval harness (`cd eval && ../docs-qa/.venv/bin/python -m pytest -q`): **18 passed**.

## Open / Optional Owner Actions

- Rotate `GEMINI_API_KEY` (the original key was previously pasted in chat) and update both staging and production via `npx wrangler secret put GEMINI_API_KEY --env <staging|production>`.
- Optional production hardening: configure `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`, `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`, UptimeRobot `/api/health` ping, and custom domain.
- Public-corpus Ragas judge evaluation (`eval/public/`) was not run because the public Vietnamese question set requires owner answer review (M2a Task 5).
- Live `/api/invoice` call against Modal GPU was tested in QA: cold start (`invoice-01.png`) hit `502` at `133.77 s` before container readiness; warm call (`receipt-05.png`) succeeded in `19.70 s` (`latency_ms: 3209`) and chained accurately with `calculate` (`599.500 -> 647.460 VNĐ`). Added `GET /api/invoice/status` warm-up on attach + 1x client retry on `502`/`504`, though a cold Modal L4 boot (~120–135 s) can still exceed a single synchronous proxy timeout.
- On multi-step `/api/chat` requests, single-request CPU (`15–31 ms`) exceeds the 10 ms Workers Free soft target (though 0 `exceededCpu` errors occurred); if sustained traffic triggers Cloudflare Error 1102, move to Workers Paid or reduce agent subrequests.
