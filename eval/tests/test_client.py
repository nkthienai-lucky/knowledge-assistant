from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from kaeval.client import AskError, Throttle, ask


def _serve(handler_cls):
    server = HTTPServer(("127.0.0.1", 0), handler_cls)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def test_parses_sources_tokens_done():
    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            body = (
                'event: sources\ndata: [{"n":1,"chunkId":"c0","docId":"d1","pageStart":2,"pageEnd":3}]\n\n'
                'event: token\ndata: {"t":"raw token "}\n\n'
                'event: ping\ndata: {}\n\n'
                'event: done\ndata: {"abstained":false,"cited":[1],"answer":"Authoritative [1]","model":"m1","version":"v1"}\n\n'
            )
            self.wfile.write(body.encode("utf-8"))

        def log_message(self, *args):
            pass

    srv, base = _serve(H)
    try:
        res = ask(base, "secret-tok", "question?", corpus="corpus", rerank=False)
        assert res.answer == "Authoritative [1]"
        assert res.cited == [1]
        assert res.abstained is False
        assert res.model == "m1"
        assert res.version == "v1"
        assert len(res.sources) == 1
        assert res.sources[0].chunk_id == "c0"
    finally:
        srv.shutdown()


def test_429_body_becomes_rate_limited():
    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            self.send_response(429)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": "rate_limited"}).encode("utf-8"))

        def log_message(self, *args):
            pass

    srv, base = _serve(H)
    try:
        with pytest.raises(AskError) as exc:
            ask(base, "secret-tok", "q")
        assert exc.value.code == "rate_limited"
        assert "secret-tok" not in str(exc.value)
    finally:
        srv.shutdown()


def test_stream_without_done_is_stream_cut():
    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'event: token\ndata: {"t":"half"}\n\n')

        def log_message(self, *args):
            pass

    srv, base = _serve(H)
    try:
        with pytest.raises(AskError) as exc:
            ask(base, "secret-tok", "q")
        assert exc.value.code == "stream_cut"
        assert "secret-tok" not in str(exc.value)
    finally:
        srv.shutdown()


def test_error_event_keeps_code():
    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'event: error\ndata: {"code":"retrieval_failed"}\n\n')

        def log_message(self, *args):
            pass

    srv, base = _serve(H)
    try:
        with pytest.raises(AskError) as exc:
            ask(base, "secret-tok", "q")
        assert exc.value.code == "sse_error:retrieval_failed"
        assert "secret-tok" not in str(exc.value)
    finally:
        srv.shutdown()


def test_timeout_never_leaks_token():
    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            time.sleep(0.3)

        def log_message(self, *args):
            pass

    srv, base = _serve(H)
    try:
        with pytest.raises(AskError) as exc:
            ask(base, "secret-tok-xyz", "q", timeout_s=0.05)
        assert exc.value.code == "timeout"
        assert "secret-tok-xyz" not in str(exc.value)
    finally:
        srv.shutdown()


def test_throttle_spaces_calls():
    now = [10.0]
    sleeps: list[float] = []

    def clock():
        return now[0]

    def sleeper(dt: float):
        sleeps.append(dt)
        now[0] += dt

    th = Throttle(4.5, clock=clock, sleeper=sleeper)
    th.wait()
    now[0] += 1.0
    th.wait()
    th.wait()
    assert sleeps == [3.5, 4.5]
