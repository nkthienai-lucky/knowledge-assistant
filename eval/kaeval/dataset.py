from __future__ import annotations

import hashlib
from pathlib import Path

from docsqa.eval.dataset import DatasetError, Question, load_questions, verify_split


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_sha256sums(sums_path: Path) -> dict[str, str]:
    if not sums_path.is_file():
        raise DatasetError(f"missing SHA256SUMS file: {sums_path}")
    expected: dict[str, str] = {}
    for line in sums_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 2:
            raise DatasetError(f"malformed SHA256SUMS line: {line}")
        digest, name = parts[0], parts[-1]
        expected[name] = digest
    return expected


def verify_sha256sums(data_dir: Path, sums_path: Path) -> str:
    expected = parse_sha256sums(sums_path)
    if not expected:
        raise DatasetError(f"empty SHA256SUMS: {sums_path}")
    for name, digest in expected.items():
        target = data_dir / name
        if not target.is_file():
            raise DatasetError(f"missing dataset file: {target}")
        actual = _sha256_file(target)
        if actual != digest:
            raise DatasetError(f"SHA-256 mismatch for {name}: expected {digest}, got {actual}")
    return _sha256_file(sums_path)


def _resolve_data_dir(set_dir: Path) -> Path:
    if (set_dir / "questions.jsonl").is_file():
        return set_dir
    # Fallback for copyrighted book set stored in ../../docs-qa/eval/protocol-v2
    fallback = set_dir.resolve().parents[2] / "docs-qa" / "eval" / "protocol-v2"
    if set_dir.name == "book" and (fallback / "questions.jsonl").is_file():
        return fallback
    raise DatasetError(f"questions.jsonl not found in {set_dir}")


def load_verified_questions(set_dir: Path, *, sums_path: Path | None = None) -> tuple[list[Question], str]:
    sums = sums_path or (set_dir / "SHA256SUMS")
    data_dir = _resolve_data_dir(set_dir)
    sums_hash = verify_sha256sums(data_dir, sums)
    questions = load_questions(data_dir / "questions.jsonl")
    verify_split(questions, data_dir / "split.json")
    return questions, sums_hash


def load_dev(set_dir: Path, *, sums_path: Path | None = None) -> list[Question]:
    questions, _ = load_verified_questions(set_dir, sums_path=sums_path)
    return [q for q in questions if q.split == "dev"]


def load_split(
    set_dir: Path,
    split: str = "dev",
    *,
    allow_held_out: bool = False,
    sums_path: Path | None = None,
) -> tuple[list[Question], str]:
    if split == "held_out" and not allow_held_out:
        raise DatasetError("held_out split is refused during dev evaluation (pass --allow-held-out in M4)")
    if split not in ("dev", "held_out"):
        raise DatasetError(f"unknown split: {split}")
    questions, sums_hash = load_verified_questions(set_dir, sums_path=sums_path)
    return [q for q in questions if q.split == split], sums_hash
