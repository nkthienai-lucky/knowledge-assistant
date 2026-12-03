from __future__ import annotations

import math
from statistics import median
from docsqa.eval.runner import SampleResult


def _percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    idx = math.ceil((p / 100.0) * len(s)) - 1
    idx = max(0, min(idx, len(s) - 1))
    return s[idx]


def summarize_run(results: list[SampleResult], meta: dict[str, object]) -> dict[str, object]:
    in_scope = [r for r in results if r.question.category != "out_of_scope"]
    oos = [r for r in results if r.question.category == "out_of_scope"]

    recalls = [r.retrieval.recall_at_k for r in in_scope if r.retrieval is not None]
    mrrs = [r.retrieval.reciprocal_rank for r in in_scope if r.retrieval is not None]

    false_refusals = sum(1 for r in in_scope if r.abstained)
    oos_refusals = sum(1 for r in oos if r.abstained)

    page_hits = 0
    cited_map = meta.get("cited_pages", {})
    if isinstance(cited_map, dict):
        for r in in_scope:
            pages = cited_map.get(r.question.id, [])
            gold = set(r.question.gold_pages)
            if isinstance(pages, list) and any(int(p) in gold for p in pages):
                page_hits += 1

    wall_map = meta.get("wall_s", {})
    walls = [float(v) for v in wall_map.values()] if isinstance(wall_map, dict) else []
    errors = meta.get("errors", {})
    models = meta.get("models", {})

    return {
        "config": meta.get("config", ""),
        "corpus": meta.get("corpus", ""),
        "rerank": meta.get("rerank", ""),
        "providers": meta.get("providers", ""),
        "dataset_sha256": meta.get("dataset_sha256", ""),
        "n_completed": len(results),
        "n_in_scope": len(in_scope),
        "n_oos": len(oos),
        "n_errors": len(errors) if isinstance(errors, dict) else 0,
        "recall_at_k": (sum(recalls) / len(recalls)) if recalls else None,
        "n_retrieval": len(recalls),
        "reciprocal_rank": (sum(mrrs) / len(mrrs)) if mrrs else None,
        "cited_page_hit": (page_hits / len(in_scope)) if in_scope else None,
        "false_refusal_rate": (false_refusals / len(in_scope)) if in_scope else None,
        "false_refusal_count": false_refusals,
        "refusal_accuracy": (oos_refusals / len(oos)) if oos else None,
        "refusal_correct_count": oos_refusals,
        "wall_p50": median(walls) if walls else None,
        "wall_p95": _percentile(walls, 95),
        "models": dict(models) if isinstance(models, dict) else {},
        "versions": list(meta.get("versions", [])) if isinstance(meta.get("versions"), list) else [],
    }
