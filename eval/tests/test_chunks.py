from __future__ import annotations

import json
from pathlib import Path

import pytest

from kaeval.chunks import ChunkMismatch, load_chunks, resolve
from kaeval.client import Source


def test_load_and_resolve_chunks(tmp_path: Path):
    p = tmp_path / "chunks.jsonl"
    p.write_text(
        json.dumps(
            {
                "id": "doc1:00000",
                "doc_id": "doc1",
                "ordinal": 0,
                "page_start": 3,
                "page_end": 4,
                "text": "hello world",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    chunks = load_chunks([p])
    resolved = resolve([Source(1, "doc1:00000", "doc1", 3, 4)], chunks)
    assert len(resolved) == 1
    assert resolved[0].text == "hello world"
    assert resolved[0].page_start == 3


def test_unknown_chunk_id_raises_mismatch(tmp_path: Path):
    p = tmp_path / "chunks.jsonl"
    p.write_text("", encoding="utf-8")
    chunks = load_chunks([p])
    with pytest.raises(ChunkMismatch, match="missing:00001"):
        resolve([Source(1, "missing:00001", "missing", 1, 1)], chunks)
