from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from kaeval.report import build_report


def _write_run(d: Path, *, cfg: str, dataset_sha: str, scores: list[dict[str, float | None]] | None = None):
    d.mkdir(parents=True, exist_ok=True)
    (d / "meta.json").write_text(
        json.dumps(
            {
                "config": cfg,
                "corpus": "corpus",
                "rerank": False,
                "providers": "default",
                "dataset_sha256": dataset_sha,
                "errors": {},
                "models": {"m1": 1},
                "wall_s": {"q1": 1.2},
                "cited_pages": {"q1": [5]},
            }
        ),
        encoding="utf-8",
    )
    (d / "results.json").write_text(
        json.dumps(
            [
                {
                    "question": {
                        "id": "q1",
                        "text": "Q?",
                        "ground_truth": "G",
                        "category": "fact",
                        "gold_pages": [5],
                        "gold_spans": ["ans"],
                        "author_date": "2026-01-01",
                        "split": "dev",
                    },
                    "config": cfg,
                    "answer": "A",
                    "abstained": False,
                    "retrieved_chunk_ids": ["c1"],
                    "retrieval_scores": [1.0],
                    "retrieval": {"recall_at_k": 1.0, "precision_at_k": 0.2, "reciprocal_rank": 1.0},
                    "contexts": ["SUPER_SECRET_RAW_CONTEXT_DO_NOT_LEAK"],
                }
            ]
        ),
        encoding="utf-8",
    )
    if scores is not None:
        (d / "scores.json").write_text(json.dumps({"judge": scores}), encoding="utf-8")


def test_nan_excluded_and_sample_counts_reported_without_context_text(tmp_path: Path):
    r1 = tmp_path / "r1"
    _write_run(
        r1,
        cfg="rerank-off",
        dataset_sha="shaA",
        scores=[
            {"faithfulness": 0.8, "context_recall": 1.0},
            {"faithfulness": float("nan"), "context_recall": None},
            {"faithfulness": 1.0, "context_recall": 0.5},
        ],
    )
    md = build_report([r1])
    assert "0.900 (2)" in md
    assert "0.750 (2)" in md
    assert "SUPER_SECRET_RAW_CONTEXT_DO_NOT_LEAK" not in md


def test_refuses_comparing_different_datasets(tmp_path: Path):
    r1 = tmp_path / "r1"
    r2 = tmp_path / "r2"
    _write_run(r1, cfg="a", dataset_sha="sha1")
    _write_run(r2, cfg="b", dataset_sha="sha2")
    with pytest.raises(ValueError, match="dataset_sha256"):
        build_report([r1, r2])
