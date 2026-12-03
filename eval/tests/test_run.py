from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

from docsqa.eval.dataset import DatasetError
from kaeval.client import AskError, AskResult, Source
from kaeval.run import ResumeMismatch, run_eval
from kaeval.summary import summarize_run

BOOK_SET = Path(__file__).resolve().parents[1] / "book"
DOCSQA_P2 = Path(__file__).resolve().parents[3] / "docs-qa" / "eval" / "protocol-v2"


def _make_chunks(tmp_path: Path) -> Path:
    p = tmp_path / "chunks.jsonl"
    rows = [
        {"id": "d1:00000", "doc_id": "d1", "ordinal": 0, "page_start": pno, "page_end": pno, "text": f"text page {pno}"}
        for pno in range(1, 260)
    ]
    p.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    return p


def _fake_set(tmp_path: Path) -> Path:
    d = tmp_path / "book"
    d.mkdir()
    shutil.copy(DOCSQA_P2 / "questions.jsonl", d / "questions.jsonl")
    shutil.copy(DOCSQA_P2 / "split.json", d / "split.json")
    shutil.copy(BOOK_SET / "SHA256SUMS", d / "SHA256SUMS")
    return d


def test_resume_skips_done_and_retries_errors(tmp_path: Path):
    set_dir = _fake_set(tmp_path)
    chunks_path = _make_chunks(tmp_path)
    out_dir = tmp_path / "run1"

    seen: list[str] = []
    fail_once = {"done": False}

    def fake_ask(base, token, question, *, corpus, rerank, providers):
        seen.append(question)
        if not fail_once["done"] and len(seen) == 3:
            fail_once["done"] = True
            raise AskError("stream_cut")
        return AskResult(
            answer="ans [1]",
            abstained=False,
            sources=[Source(1, "d1:00000", "d1", 1, 1)],
            cited=[1],
            model="m1" if len(seen) % 2 else "m2",
            version="v1",
            wall_s=0.5,
        )

    r1, m1 = run_eval(
        set_dir=set_dir,
        chunks_paths=[chunks_path],
        out_dir=out_dir,
        base_url="http://x",
        token="t",
        config="cfg",
        corpus="corpus",
        rerank=False,
        providers="default",
        throttle_s=0.0,
        ask_fn=fake_ask,
    )
    assert len(r1) == 23
    assert len(m1["errors"]) == 1  # type: ignore[arg-type]

    seen.clear()
    r2, m2 = run_eval(
        set_dir=set_dir,
        chunks_paths=[chunks_path],
        out_dir=out_dir,
        base_url="http://x",
        token="t",
        config="cfg",
        corpus="corpus",
        rerank=False,
        providers="default",
        throttle_s=0.0,
        ask_fn=fake_ask,
    )
    assert len(seen) == 1
    assert len(r2) == 24
    assert len(m2["errors"]) == 0  # type: ignore[arg-type]
    s = summarize_run(r2, m2)
    assert len(s["models"]) == 2  # type: ignore[arg-type]


def test_resume_refuses_other_config_or_worker_version(tmp_path: Path):
    set_dir = _fake_set(tmp_path)
    chunks_path = _make_chunks(tmp_path)
    out_dir = tmp_path / "run1"

    def fake_ask(base, token, question, *, corpus, rerank, providers):
        return AskResult("a [1]", False, [Source(1, "d1:00000", "d1", 1, 1)], [1], "m1", "v1", 0.1)

    run_eval(
        set_dir=set_dir,
        chunks_paths=[chunks_path],
        out_dir=out_dir,
        base_url="http://x",
        token="t",
        config="cfgA",
        corpus="corpus",
        rerank=False,
        providers="default",
        throttle_s=0.0,
        ask_fn=fake_ask,
    )

    with pytest.raises(ResumeMismatch):
        run_eval(
            set_dir=set_dir,
            chunks_paths=[chunks_path],
            out_dir=out_dir,
            base_url="http://x",
            token="t",
            config="cfgB",
            corpus="corpus",
            rerank=False,
            providers="default",
            throttle_s=0.0,
            ask_fn=fake_ask,
        )

    # Simulate partial run with version v1 and then worker changed to v2 on resume
    meta_path = out_dir / "meta.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    results_path = out_dir / "results.json"
    res = json.loads(results_path.read_text(encoding="utf-8"))
    results_path.write_text(json.dumps(res[:-1]), encoding="utf-8")
    meta["versions"] = ["v1"]
    meta_path.write_text(json.dumps(meta), encoding="utf-8")

    def fake_ask_v2(base, token, question, *, corpus, rerank, providers):
        return AskResult("a [1]", False, [Source(1, "d1:00000", "d1", 1, 1)], [1], "m1", "v2", 0.1)

    with pytest.raises(ResumeMismatch, match="worker version changed"):
        run_eval(
            set_dir=set_dir,
            chunks_paths=[chunks_path],
            out_dir=out_dir,
            base_url="http://x",
            token="t",
            config="cfgA",
            corpus="corpus",
            rerank=False,
            providers="default",
            throttle_s=0.0,
            ask_fn=fake_ask_v2,
        )


def test_errored_question_is_not_counted_as_abstain(tmp_path: Path):
    set_dir = _fake_set(tmp_path)
    chunks_path = _make_chunks(tmp_path)
    out_dir = tmp_path / "run_err"

    def fake_ask(base, token, question, *, corpus, rerank, providers):
        raise AskError("timeout")

    results, meta = run_eval(
        set_dir=set_dir,
        chunks_paths=[chunks_path],
        out_dir=out_dir,
        base_url="http://x",
        token="t",
        config="cfg",
        corpus="corpus",
        rerank=False,
        providers="default",
        throttle_s=0.0,
        ask_fn=fake_ask,
    )
    assert results == []
    s = summarize_run(results, meta)
    assert s["n_errors"] == 24
    assert s["n_completed"] == 0
    assert s["false_refusal_count"] == 0
    assert s["refusal_correct_count"] == 0


def test_held_out_split_is_refused(tmp_path: Path):
    set_dir = _fake_set(tmp_path)
    chunks_path = _make_chunks(tmp_path)
    with pytest.raises(DatasetError, match="held_out"):
        run_eval(
            set_dir=set_dir,
            chunks_paths=[chunks_path],
            out_dir=tmp_path / "r",
            base_url="http://x",
            token="t",
            config="c",
            corpus="corpus",
            rerank=False,
            providers="default",
            split="held_out",
        )
