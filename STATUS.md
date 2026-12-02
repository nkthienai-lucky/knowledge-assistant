# STATUS

Date: 2026-12-02
Commits: Task 1 scaffold `917dafa` (chunker), Task 2 `ka-pdf` `1564d8e`, Task 3 `ka-ingest` in the commit after it (see `git log -1`)

## State: M1 in progress

Nothing is deployed yet.

## What exists

- Cargo workspace (edition 2024, members `crates/*`).
- `crates/ka-chunk`: `Page`, `Chunk`, `ChunkConfig` (512 / 64 words), `normalize_text` (NFC, whitespace collapsed), `chunk_pages` (page-aware, overlapping windows, ids `"{doc_id}:{ordinal:05}"`).
- `crates/ka-pdf`: `extract_pages` (per-page text, 1-based, normalized; `Extractor::Lopdf` default or `PdfExtract`; 300-page limit; library panics become `PdfError::Parse`), `quality` (page < 50 chars is empty; `scanned` when more than half are empty), `check_diacritics` (Rust port of `docs-qa` `check_diacritics`, min ratio 0.9, min 1000 chars, no `nfd_ratio`).
- `crates/ka-ingest`: CLI `ka-ingest --pdf --namespace --title --source --license --out [--extractor lopdf|pdf-extract] [--dry-run]`. Reads the PDF, `doc_id` = first 16 hex of SHA-256 of the file, refuses scanned PDFs ("no text layer") and PDFs with no chunks, chunks with `ka_chunk` defaults, embeds with Workers AI `@cf/qwen/qwen3-embedding-0.6b` over the REST API (batches of 32; retries 429, 5xx and transport errors 3 times after the first try, waits 1 s, 2 s, 4 s; the token never appears in errors or `Debug`). Writes `vectors.ndjson` (Vectorize format) and `d1.sql` (delete-then-insert by `doc_id`, one INSERT per row, safe to re-run); `--dry-run` skips embedding and writes `chunks.jsonl` plus `d1.sql`. Embedding needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (optional `CLOUDFLARE_API_BASE_URL`).
- `worker/migrations/0001_init.sql`: D1 schema (`documents`, `chunks`, `chunks_fts` FTS5) created in Task 3 so `d1.sql` can be tested; the Worker itself is not built yet.
- `scripts/load-corpus.sh <env> <out-dir>`: runs `wrangler vectorize upsert ka-<env>-vec` and `wrangler d1 execute ka-<env>-db --remote`. Only syntax-checked (`bash -n`) and its argument checks run; never executed against Cloudflare.

## Verified

- `cargo test -p ka-chunk` and `cargo clippy -p ka-chunk --all-targets -- -D warnings` pass locally (2026-12-02).
- `cargo test -p ka-pdf` (12 pass, 1 ignored) and `cargo clippy -p ka-pdf --all-targets -- -D warnings` pass locally (2026-12-02).
- `cargo test -p ka-ingest` (18 pass: SQL escaping and idempotency on rusqlite with the real migration, NDJSON shape, scanned-PDF refusal, embed batching/retry/token-redaction with mocked HTTP) and `cargo clippy --workspace --all-targets -- -D warnings` pass locally (2026-12-02).
- Real-book dry run (release build, about 29 s): `doc_id` 3a357be041df101c (matches `docs-qa/docs/corpus.md`), 265 pages, 2 empty, 253 chunks, `d1.sql` 1.4 MB, longest statement 4.3 KB.
- Real book (`KA_BOOK_PDF=... cargo test -p ka-pdf -- --ignored`, debug build, about 24 s): Lopdf gives 265 pages, 263 with at least 50 chars, not flagged scanned.
- `check_diacritics` was compared with the Python reference on mojibake samples (replacement chars and Latin-1 mojibake: ratio 1/3, same text_chars). The `PdfExtract` extractor is only tested on a synthetic PDF, not the real book.

## Not done / unverified

- Everything else in M1: the TypeScript edge query path, the Worker, deployment.
- Real embedding calls: the Workers AI REST endpoint and response shape come from the plan and are only exercised against a mock server; no live call was made (no credentials used). `vectors.ndjson` has not been inserted into a real Vectorize index and `d1.sql` has not been run on real D1 (only on in-memory SQLite with FTS5).
- Re-ingesting changed text: the script uses `wrangler vectorize upsert` (overwrites existing ids; not verified live). If a re-ingest produces fewer chunks, vectors of the dropped chunk ids stay in the index (D1 rows are cleaned up by `d1.sql`).
- `--namespace` must match `[a-z0-9_-]`, 1-64 bytes (checked before anything is written); a dry run and a real run remove each other's stale `chunks.jsonl` / `vectors.ndjson` in `--out`.
- PDF text extraction: Workers AI `toMarkdown` returned 0 characters on the target book (see `LESSONS.md`); the Rust `ka-pdf` extractor (lopdf) is the replacement and works on the book locally; `ka-ingest` now wires it into the artifact pipeline (dry run only on the real book).
- `check_diacritics` has not been run on the real book text (English book, so it is not expected to be a meaningful gate there).

## How to run tests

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

1. Task 4: the Worker around `worker/migrations/0001_init.sql` (TypeScript query path), then a first real ingest (`ka-ingest` without `--dry-run`, then `scripts/load-corpus.sh`) on staging.
2. Decide whether to keep the `PdfExtract` extractor or drop it if Lopdf suffices.
3. TypeScript query path on Workers.
