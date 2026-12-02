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

## Worker (TypeScript, `worker/`)

The edge request path. Currently a scaffold: `GET /api/health` (open) and a staging bearer token (`STAGING_TOKEN`) required on every other `/api/*` route. Secrets are never in `wrangler.jsonc`; copy `worker/.dev.vars.example` to `worker/.dev.vars` (gitignored) for local dev.

```bash
cd worker
npm install
npm test            # vitest-pool-workers, local D1 with migrations applied, no network needed
npx tsc --noEmit
npx wrangler deploy --dry-run --env staging --outdir /tmp/ka-dry   # bundle check only
```

Tests use `wrangler.test.jsonc` (no `AI` binding, so no remote session); `wrangler.jsonc` is the deploy config, with `env.staging` (its D1 `database_id` is a placeholder until staging resources are created).
