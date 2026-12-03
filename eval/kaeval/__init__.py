"""Evaluation harness for knowledge-assistant."""

from __future__ import annotations

import sys
from pathlib import Path

_DOCSQA_SRC = Path(__file__).resolve().parents[2] / "docs-qa" / "src"
if _DOCSQA_SRC.is_dir() and str(_DOCSQA_SRC) not in sys.path:
    sys.path.append(str(_DOCSQA_SRC))
