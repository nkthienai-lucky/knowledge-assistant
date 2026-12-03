from __future__ import annotations

import json
from pathlib import Path

from docsqa.chunking import Chunk


class ChunkMismatch(KeyError):
    """Raised when a retrieved chunkId from the Worker is missing from local dry-run chunks."""

    def __init__(self, chunk_id: str) -> None:
        super().__init__(f"chunkId {chunk_id!r} not found in local chunks.jsonl")
        self.chunk_id = chunk_id


def load_chunks(paths: list[Path]) -> dict[str, Chunk]:
    chunks: dict[str, Chunk] = {}
    for path in paths:
        with path.open(encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                row = json.loads(line)
                cid = str(row["id"])
                chunks[cid] = Chunk(
                    chunk_id=cid,
                    doc_id=str(row["doc_id"]),
                    text=str(row["text"]),
                    page_start=int(row["page_start"]),
                    page_end=int(row["page_end"]),
                    section=None,
                    ordinal=int(row["ordinal"]),
                )
    return chunks


def resolve(sources: list[object], chunks: dict[str, Chunk]) -> list[Chunk]:
    resolved: list[Chunk] = []
    for src in sources:
        cid = getattr(src, "chunk_id", None) or src["chunk_id"]  # type: ignore[index]
        if cid not in chunks:
            raise ChunkMismatch(str(cid))
        resolved.append(chunks[str(cid)])
    return resolved
