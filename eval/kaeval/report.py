from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

from docsqa.eval.runner import load_sample_results

from .summary import summarize_run


def _fmt_float(val: float | None, digits: int = 3) -> str:
    if val is None:
        return "—"
    return f"{val:.{digits}f}"


def _mean_valid(values: list[float | None]) -> tuple[float | None, int]:
    clean = [v for v in values if v is not None and not math.isnan(v)]
    if not clean:
        return None, 0
    return sum(clean) / len(clean), len(clean)


def build_report(run_dirs: list[Path], *, allow_different_datasets: bool = False) -> str:
    if not run_dirs:
        raise ValueError("at least one run directory is required")

    rows: list[dict[str, object]] = []
    datasets: set[str] = set()

    for d in run_dirs:
        meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
        results = load_sample_results(d / "results.json") if (d / "results.json").is_file() else []
        s = summarize_run(results, meta)
        datasets.add(str(s["dataset_sha256"]))

        scores_path = d / "scores.json"
        if scores_path.is_file():
            raw_scores = json.loads(scores_path.read_text(encoding="utf-8"))
            judge_list = next(iter(raw_scores.values()), []) if isinstance(raw_scores, dict) else []
            faith, n_faith = _mean_valid([item.get("faithfulness") for item in judge_list])
            crecall, n_crecall = _mean_valid([item.get("context_recall") for item in judge_list])
            s["faithfulness"] = faith
            s["n_faithfulness"] = n_faith
            s["context_recall"] = crecall
            s["n_context_recall"] = n_crecall
        else:
            s["faithfulness"] = None
            s["n_faithfulness"] = 0
            s["context_recall"] = None
            s["n_context_recall"] = 0

        rows.append(s)

    if len(datasets) > 1 and not allow_different_datasets:
        raise ValueError("refusing to compare runs with different dataset_sha256")

    lines = [
        "# Evaluation Report",
        "",
        "| Config | Corpus | Rerank | Recall@5 (n) | MRR (n) | Cited Page Hit | False Refusal | Refusal Acc (n) | Faithfulness (n) | Context Recall (n) | Wall p50/p95 (s) | Errors | Models |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
    ]
    for r in rows:
        n_in = r["n_in_scope"]
        n_ret = r["n_retrieval"]
        n_oos = r["n_oos"]
        models_str = ", ".join(f"{k} ({v})" for k, v in (r["models"] or {}).items()) or "—"  # type: ignore[union-attr]
        wall_str = f"{_fmt_float(r['wall_p50'], 2)} / {_fmt_float(r['wall_p95'], 2)}"  # type: ignore[arg-type]
        faith_str = (
            f"{_fmt_float(r['faithfulness'], 3)} ({r['n_faithfulness']})"  # type: ignore[arg-type]
            if r["n_faithfulness"]
            else "—"
        )
        crecall_str = (
            f"{_fmt_float(r['context_recall'], 3)} ({r['n_context_recall']})"  # type: ignore[arg-type]
            if r["n_context_recall"]
            else "—"
        )
        lines.append(
            f"| {r['config']} | {r['corpus']} | {r['rerank']} | "
            f"{_fmt_float(r['recall_at_k'], 3)} ({n_ret}) | "  # type: ignore[arg-type]
            f"{_fmt_float(r['reciprocal_rank'], 3)} ({n_ret}) | "  # type: ignore[arg-type]
            f"{_fmt_float(r['cited_page_hit'], 3)} ({n_in}) | "  # type: ignore[arg-type]
            f"{r['false_refusal_count']}/{n_in} ({_fmt_float(r['false_refusal_rate'], 3)}) | "  # type: ignore[arg-type]
            f"{r['refusal_correct_count']}/{n_oos} ({_fmt_float(r['refusal_accuracy'], 3)}) | "  # type: ignore[arg-type]
            f"{faith_str} | {crecall_str} | {wall_str} | {r['n_errors']} | {models_str} |"
        )
    lines.append("")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build markdown eval report from run dirs")
    parser.add_argument("--runs", nargs="+", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--allow-different-datasets", action="store_true")
    args = parser.parse_args()

    md = build_report(args.runs, allow_different_datasets=args.allow_different_datasets)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(md, encoding="utf-8")


if __name__ == "__main__":
    main()
