from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from docsqa.eval.dataset import DatasetError
from kaeval.dataset import load_dev, load_split

BOOK_SET = Path(__file__).resolve().parents[1] / "book"
DOCSQA_P2 = Path(__file__).resolve().parents[3] / "docs-qa" / "eval" / "protocol-v2"


def test_loads_24_dev_questions():
    qs = load_dev(BOOK_SET)
    assert len(qs) == 24


def test_refuses_edited_file(tmp_path: Path):
    set_dir = tmp_path / "book"
    set_dir.mkdir()
    shutil.copy(DOCSQA_P2 / "questions.jsonl", set_dir / "questions.jsonl")
    shutil.copy(DOCSQA_P2 / "split.json", set_dir / "split.json")
    shutil.copy(BOOK_SET / "SHA256SUMS", set_dir / "SHA256SUMS")

    # Edit one byte in questions.jsonl
    q_path = set_dir / "questions.jsonl"
    q_path.write_text(q_path.read_text(encoding="utf-8") + " ", encoding="utf-8")

    with pytest.raises(DatasetError, match="SHA-256 mismatch"):
        load_dev(set_dir)


def test_never_returns_held_out():
    qs = load_dev(BOOK_SET)
    assert {q.split for q in qs} == {"dev"}


def test_held_out_is_refused_by_default():
    with pytest.raises(DatasetError, match="held_out"):
        load_split(BOOK_SET, split="held_out")
