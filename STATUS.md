# STATUS

Date: 2026-12-02
Commit: Task 1 scaffold `917dafa` ("feat: workspace scaffold and page-aware chunker"); `ka-pdf` added in the commit after it (see `git log -1`)

## State: M1 in progress

Nothing is deployed yet.

## What exists

- Cargo workspace (edition 2024, members `crates/*`).
- `crates/ka-chunk`: `Page`, `Chunk`, `ChunkConfig` (512 / 64 words), `normalize_text` (NFC, whitespace collapsed), `chunk_pages` (page-aware, overlapping windows, ids `"{doc_id}:{ordinal:05}"`).
- `crates/ka-pdf`: `extract_pages` (per-page text, 1-based, normalized; `Extractor::Lopdf` default or `PdfExtract`; 300-page limit; library panics become `PdfError::Parse`), `quality` (page < 50 chars is empty; `scanned` when more than half are empty), `check_diacritics` (Rust port of `docs-qa` `check_diacritics`, min ratio 0.9, min 1000 chars, no `nfd_ratio`).

## Verified

- `cargo test -p ka-chunk` and `cargo clippy -p ka-chunk --all-targets -- -D warnings` pass locally (2026-12-02).
- `cargo test -p ka-pdf` (12 pass, 1 ignored) and `cargo clippy -p ka-pdf --all-targets -- -D warnings` pass locally (2026-12-02).
- Real book (`KA_BOOK_PDF=... cargo test -p ka-pdf -- --ignored`, debug build, about 24 s): Lopdf gives 265 pages, 263 with at least 50 chars, not flagged scanned.
- `check_diacritics` was compared with the Python reference on mojibake samples (replacement chars and Latin-1 mojibake: ratio 1/3, same text_chars). The `PdfExtract` extractor is only tested on a synthetic PDF, not the real book.

## Not done / unverified

- Everything else in M1: the ingest pipeline, embeddings, storage, the TypeScript edge query path, deployment.
- PDF text extraction: Workers AI `toMarkdown` returned 0 characters on the target book (see `LESSONS.md`); the Rust `ka-pdf` extractor (lopdf) is the replacement and works on the book locally, but is not wired into any pipeline yet.
- `check_diacritics` has not been run on the real book text (English book, so it is not expected to be a meaningful gate there).

## How to run tests

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cargo test -p ka-chunk -p ka-pdf
cargo clippy -p ka-chunk -p ka-pdf --all-targets -- -D warnings
# real book (read-only, never copy into the repo):
KA_BOOK_PDF=/path/to/English-Vocabulary-in-Use-Pre-Intermediate.pdf cargo test -p ka-pdf -- --ignored
```

## Next steps (ranked)

1. Next M1 tasks per the plan (Rust ingest crates consuming `ka_chunk` and `ka_pdf`).
2. Decide whether to keep the `PdfExtract` extractor or drop it if Lopdf suffices.
3. TypeScript query path on Workers.
