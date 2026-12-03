from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True)
class Source:
    n: int
    chunk_id: str
    doc_id: str
    page_start: int
    page_end: int


@dataclass(frozen=True)
class AskResult:
    answer: str
    abstained: bool
    sources: list[Source]
    cited: list[int]
    model: str
    version: str
    wall_s: float


class AskError(RuntimeError):
    """Error during POST /api/ask; never carries credentials."""

    def __init__(self, code: str) -> None:
        super().__init__(f"ask failed: {code}")
        self.code = code


class Throttle:
    def __init__(
        self,
        min_interval_s: float,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleeper: Callable[[float], None] = time.sleep,
    ) -> None:
        self.min_interval_s = max(0.0, min_interval_s)
        self._clock = clock
        self._sleeper = sleeper
        self._last: float | None = None

    def wait(self) -> None:
        if self.min_interval_s <= 0:
            return
        now = self._clock()
        if self._last is not None:
            remaining = self.min_interval_s - (now - self._last)
            if remaining > 0:
                self._sleeper(remaining)
                now = self._clock()
        self._last = now


def _parse_sse_events(raw: str) -> list[tuple[str, object]]:
    events: list[tuple[str, object]] = []
    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    for block in normalized.split("\n\n"):
        if not block.strip():
            continue
        event = "message"
        data_lines: list[str] = []
        for line in block.split("\n"):
            if line.startswith(":"):
                continue
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                val = line[5:]
                if val.startswith(" "):
                    val = val[1:]
                data_lines.append(val)
        if data_lines:
            try:
                payload = json.loads("\n".join(data_lines))
            except json.JSONDecodeError as exc:
                raise AskError("stream_cut") from exc
            events.append((event, payload))
    return events


def ask(
    base: str,
    token: str,
    question: str,
    corpus: str = "corpus",
    *,
    rerank: bool = False,
    providers: str = "default",
    timeout_s: float = 90.0,
) -> AskResult:
    url = base.rstrip("/") + "/api/ask"
    body = json.dumps(
        {
            "question": question,
            "corpus": corpus,
            "rerank": rerank,
            "providers": providers,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "User-Agent": "knowledge-assistant-eval/0.1",
        },
    )
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as err:
        code = f"http_{err.code}"
        try:
            err_body = json.loads(err.read().decode("utf-8"))
            if isinstance(err_body, dict) and err_body.get("error") in ("rate_limited", "daily_limit"):
                code = str(err_body["error"])
        except Exception:
            pass
        raise AskError(code) from None
    except (TimeoutError, socket.timeout):
        raise AskError("timeout") from None
    except urllib.error.URLError as err:
        if isinstance(err.reason, (TimeoutError, socket.timeout)):
            raise AskError("timeout") from None
        raise AskError("stream_cut") from None
    except OSError:
        raise AskError("stream_cut") from None

    wall_s = time.monotonic() - t0
    events = _parse_sse_events(raw)
    sources: list[Source] = []
    done_data: dict[str, object] | None = None

    for ev, data in events:
        if ev == "error":
            err_code = "unknown"
            if isinstance(data, dict) and isinstance(data.get("code"), str):
                err_code = data["code"]
            raise AskError(f"sse_error:{err_code}")
        elif ev == "sources" and isinstance(data, list):
            sources = [
                Source(
                    n=int(s["n"]),
                    chunk_id=str(s["chunkId"]),
                    doc_id=str(s["docId"]),
                    page_start=int(s["pageStart"]),
                    page_end=int(s["pageEnd"]),
                )
                for s in data
            ]
        elif ev == "done" and isinstance(data, dict):
            done_data = data

    if done_data is None:
        raise AskError("stream_cut")

    return AskResult(
        answer=str(done_data.get("answer", "")),
        abstained=bool(done_data.get("abstained", False)),
        sources=sources,
        cited=[int(c) for c in done_data.get("cited", [])],  # type: ignore[union-attr]
        model=str(done_data.get("model", "")),
        version=str(done_data.get("version", "")),
        wall_s=wall_s,
    )
