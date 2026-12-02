# LESSONS

Append-only log. Entry format: date, kind, what happened, why, what to do next time.

## 2026-12-02 WARNING: Workers AI toMarkdown returns no text for the book PDF

- What happened: `toMarkdown` returned HTTP 200 but 0 text characters on every page of the 265-page English Vocabulary PDF. The same result came back for 2 MB and 7 MB slices of it. A self-made 1-page PDF converted fine.
- Why: not determined. The success status hides the failure, and the problem looks specific to the book's PDF structure, not size.
- Next time: never treat HTTP 200 as success; assert extracted character count > 0 per page. Test extraction on the real target document before building on it, not only on a synthetic PDF.

## 2026-12-02 WARNING: Rust/WASM is too slow for the Workers Free request path

- What happened: measured query-path CPU time on Workers against the 10 ms Free limit. workers-rs: median 20 ms (p90 31 ms). Optimized Rust: 17.5 ms. Plain JS: 5 ms (max 9 ms).
- Why: likely WASM instantiation and runtime overhead on a small request handler, but this was not profiled. Only plain JS fit under 10 ms in the measurements.
- Next time: the edge request path is TypeScript. Keep Rust for ingest/offline work. Measure CPU on the target plan's limit before choosing a language for a Worker.

## 2026-12-02 WARNING: building worker-build needed vendored OpenSSL

- What happened: building `worker-build` failed for lack of OpenSSL; this WSL has no `libssl-dev` and no sudo, so it only built with vendored OpenSSL.
- Why: a native-tls dependency links the system OpenSSL.
- Next time: use `ureq` with rustls, not native-tls, in this repo. Avoid dependencies that need system C libraries.

## 2026-12-02 WARNING: a literal "?" mojibake slips past check_diacritics

- What happened: the Task 2 brief expected `check_diacritics("Ti?ng Vi?t ...")` to give a ratio below 0.9. The faithful Rust port (and the Python reference, run to confirm) gives 1.0 and `passed`, because `?` is excluded from the token class, so "Ti?ng" splits into the valid tokens "Ti" and "ng".
- Why: the tokenizer treats `?` as a separator. Only real mojibake (U+FFFD replacement characters, or UTF-8 read as Latin-1) lowers the ratio (1/3 on both samples).
- Next time: write tests from the reference's actual output, not from an assumed behaviour. The gate does not catch text where lost diacritics were replaced by a literal `?`; add a separate check if an extractor ever produces that.

## 2026-12-02 WARNING: httpmock cannot script a response sequence; the ingest embed flow is only mock-tested

- What happened: the retry test (first reply 429, then 200) needs a stateful server, which `httpmock` 0.7 does not offer without racing a second thread. The test uses a small scripted `TcpListener` server instead; `httpmock` covers batching, headers, 5xx and token redaction.
- Why: matching is by request, not by call count. Also, no live Workers AI or Vectorize call was made in this task (no credentials), so the REST path, the response shape and `vectorize upsert` re-run behaviour are unverified against the real services.
- Next time: do one small real embed (a single text) and one real `load-corpus.sh` on staging before trusting the pipeline; confirm that `vectorize upsert` overwrites existing ids (the plan said `insert`, which may skip them; the controller chose upsert).
