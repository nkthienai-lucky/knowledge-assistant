# STATUS

Date: 2026-12-02
Commit: see `git log -1` (the scaffold commit "feat: workspace scaffold and page-aware chunker")

## State: M1 in progress

Nothing is deployed yet.

## What exists

- Cargo workspace (edition 2024, members `crates/*`).
- `crates/ka-chunk`: `Page`, `Chunk`, `ChunkConfig` (512 / 64 words), `normalize_text` (NFC, whitespace collapsed), `chunk_pages` (page-aware, overlapping windows, ids `"{doc_id}:{ordinal:05}"`).

## Verified

- `cargo test -p ka-chunk` and `cargo clippy -p ka-chunk --all-targets -- -D warnings` pass locally (2026-12-02).

## Not done / unverified

- Everything else in M1: the ingest pipeline, embeddings, storage, the TypeScript edge query path, deployment.
- PDF text extraction: Workers AI `toMarkdown` returned 0 characters on the target book (see `LESSONS.md`); the replacement is undecided.

## How to run tests

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cargo test -p ka-chunk
cargo clippy -p ka-chunk --all-targets -- -D warnings
```

## Next steps (ranked)

1. Next M1 tasks per the plan (Rust ingest crates consuming `ka_chunk`).
2. Choose a PDF text-extraction route that works on the 265-page English Vocabulary PDF.
3. TypeScript query path on Workers.
