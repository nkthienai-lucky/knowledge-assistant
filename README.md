# knowledge-assistant

Stage 5 capstone: a retrieval-augmented knowledge assistant over uploaded PDF documents, with citations back to the source page. Ingestion and chunking are written in Rust (a Cargo workspace under `crates/`); the edge query path is TypeScript, because the Workers Free CPU limit (10 ms) ruled out a Rust/WASM request path (see `LESSONS.md`).

The design is in `AI-Engineer-Roadmap/docs/superpowers/specs/2026-12-02-capstone-stage-5-design.md`. That spec is a local-only document (the `docs/superpowers/` path is untracked and not pushed), so the link will not resolve on a clone.

Current crates: `ka-chunk` (page-aware word-window chunker), `ka-pdf` (per-page PDF text extraction with lopdf or pdf-extract, scanned-PDF and Vietnamese-diacritics quality checks).
