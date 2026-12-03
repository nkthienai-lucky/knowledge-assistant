from __future__ import annotations

import argparse
import json
import os
from datetime import datetime, timezone
from pathlib import Path

from docsqa.eval.metrics import retrieval_metrics
from docsqa.eval.runner import SampleResult, load_sample_results, save_sample_results
from docsqa.generation import strip_citation_markers

from .chunks import load_chunks, resolve
from .client import AskError, AskResult, Throttle, ask
from .dataset import DatasetError, load_split


class ResumeMismatch(ValueError):
    """Raised when resuming a run directory with a different configuration or worker version."""


def _read_staging_token(repo_root: Path) -> str:
    env_tok = os.environ.get("STAGING_TOKEN", "").strip()
    if env_tok:
        return env_tok
    dev_vars = repo_root / "worker" / ".dev.vars"
    if dev_vars.is_file():
        for line in dev_vars.read_text(encoding="utf-8").splitlines():
            if line.startswith("STAGING_TOKEN="):
                val = line.split("=", 1)[1].strip()
                if val:
                    return val
    raise RuntimeError("STAGING_TOKEN is not set in environment or worker/.dev.vars")


def _cited_page_list(res: AskResult) -> list[int]:
    by_n = {s.n: s for s in res.sources}
    pages: list[int] = []
    for n in res.cited:
        src = by_n.get(n)
        if src:
            pages.extend(range(src.page_start, src.page_end + 1))
    return sorted(set(pages))


def run_eval(
    *,
    set_dir: Path,
    chunks_paths: list[Path],
    out_dir: Path,
    base_url: str,
    token: str,
    config: str,
    corpus: str,
    rerank: bool,
    providers: str,
    split: str = "dev",
    allow_held_out: bool = False,
    throttle_s: float | None = None,
    ask_fn=ask,
) -> tuple[list[SampleResult], dict[str, object]]:
    questions, dataset_sha = load_split(set_dir, split=split, allow_held_out=allow_held_out)
    chunks = load_chunks(chunks_paths)

    out_dir.mkdir(parents=True, exist_ok=True)
    results_path = out_dir / "results.json"
    meta_path = out_dir / "meta.json"

    results: list[SampleResult] = []
    meta: dict[str, object] = {
        "config": config,
        "corpus": corpus,
        "split": split,
        "rerank": rerank,
        "providers": providers,
        "dataset_sha256": dataset_sha,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "versions": [],
        "models": {},
        "errors": {},
        "wall_s": {},
        "cited_pages": {},
    }

    if meta_path.is_file():
        existing_meta = json.loads(meta_path.read_text(encoding="utf-8"))
        for key in ("config", "corpus", "split", "rerank", "providers", "dataset_sha256"):
            if existing_meta.get(key) != meta[key]:
                raise ResumeMismatch(f"existing run {out_dir} has {key}={existing_meta.get(key)!r}, expected {meta[key]!r}")
        meta = existing_meta
        if results_path.is_file():
            results = load_sample_results(results_path)

    done_ids = {r.question.id for r in results}
    wait_s = throttle_s if throttle_s is not None else (4.5 if corpus == "public" and providers != "fallback_only" else 0.0)
    throttle = Throttle(wait_s)

    for q in questions:
        if q.id in done_ids:
            continue
        throttle.wait()
        try:
            res: AskResult = ask_fn(
                base_url,
                token,
                q.text,
                corpus=corpus,
                rerank=rerank,
                providers=providers,
            )
        except AskError as err:
            errors = meta.setdefault("errors", {})
            assert isinstance(errors, dict)
            errors[q.id] = err.code
            meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            continue

        # Check worker version consistency across resumed runs
        versions = meta.setdefault("versions", [])
        assert isinstance(versions, list)
        if res.version:
            if versions and res.version not in versions:
                raise ResumeMismatch(f"worker version changed during run: {versions[0]} -> {res.version}")
            if res.version not in versions:
                versions.append(res.version)

        # Resolve retrieved chunks against local dry-run chunks.jsonl (raises ChunkMismatch if stale)
        resolved = resolve(res.sources, chunks)

        retrieval = None
        if q.category != "out_of_scope" and resolved:
            retrieval = retrieval_metrics(resolved, q.gold_pages, q.gold_spans, 5)
        elif q.category != "out_of_scope" and not resolved:
            from docsqa.eval.metrics import RetrievalScores
            retrieval = RetrievalScores(recall_at_k=0.0, precision_at_k=0.0, reciprocal_rank=0.0)

        sample = SampleResult(
            question=q,
            config=config,
            answer=strip_citation_markers(res.answer),
            abstained=res.abstained,
            retrieved_chunk_ids=[s.chunk_id for s in res.sources],
            retrieval_scores=[1.0 / (i + 1) for i in range(len(res.sources))],
            retrieval=retrieval,
            contexts=[c.text for c in resolved],
        )
        results.append(sample)
        done_ids.add(q.id)

        errors = meta.setdefault("errors", {})
        if isinstance(errors, dict):
            errors.pop(q.id, None)

        models = meta.setdefault("models", {})
        assert isinstance(models, dict)
        m_key = res.model or "unknown"
        models[m_key] = int(models.get(m_key, 0)) + 1

        wall_map = meta.setdefault("wall_s", {})
        assert isinstance(wall_map, dict)
        wall_map[q.id] = round(res.wall_s, 4)

        cited_map = meta.setdefault("cited_pages", {})
        assert isinstance(cited_map, dict)
        cited_map[q.id] = _cited_page_list(res)

        save_sample_results(results, results_path)
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return results, meta


def main() -> None:
    parser = argparse.ArgumentParser(description="Run knowledge-assistant staging eval")
    parser.add_argument("--set", dest="dataset", choices=["book", "public"], required=True)
    parser.add_argument("--chunks", nargs="+", type=Path, required=True)
    parser.add_argument("--config", required=True)
    parser.add_argument("--rerank", choices=["on", "off"], required=True)
    parser.add_argument("--providers", choices=["default", "fallback_only"], default="default")
    parser.add_argument("--split", choices=["dev", "held_out"], default="dev")
    parser.add_argument("--allow-held-out", action="store_true")
    parser.add_argument("--base", default="https://knowledge-assistant-staging.khackho01125.workers.dev")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()

    eval_root = Path(__file__).resolve().parents[1]
    repo_root = eval_root.parent
    corpus = "corpus" if args.dataset == "book" else "public"
    token = _read_staging_token(repo_root)

    try:
        results, meta = run_eval(
            set_dir=eval_root / args.dataset,
            chunks_paths=args.chunks,
            out_dir=args.out,
            base_url=args.base,
            token=token,
            config=args.config,
            corpus=corpus,
            rerank=(args.rerank == "on"),
            providers=args.providers,
            split=args.split,
            allow_held_out=args.allow_held_out,
        )
    except (DatasetError, ResumeMismatch) as err:
        raise SystemExit(f"error: {err}") from err

    from .summary import summarize_run
    print(json.dumps(summarize_run(results, meta), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
