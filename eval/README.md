# knowledge-assistant Eval Harness

Calls the staging Worker `POST /api/ask` over HTTP, resolves returned `chunkId` values against local `ka-ingest --dry-run` `chunks.jsonl` files, and computes retrieval, citation, refusal, and latency metrics using `docsqa.eval.metrics` (`../../docs-qa`).

## Running unit tests

```bash
cd eval
../docs-qa/.venv/bin/python -m pytest -q
# or: PYTHONPATH=.:../../docs-qa/src pytest -q
```

## Notes
- Only `dev` split is run during tuning. `--split held_out` is rejected unless `--allow-held-out` is passed explicitly for the final M4 evaluation.
- `eval/book/questions.jsonl` and `eval/book/split.json` are gitignored (copyrighted book excerpts); `load_dev` checks `eval/book/SHA256SUMS` against `../../docs-qa/eval/protocol-v2/`.
- `answer_relevancy` in Ragas requires local Ollama embeddings (`docs-qa` `OllamaEmbedder`); retrieval, citation, refusal, and wall-time metrics work offline/without Ollama.
