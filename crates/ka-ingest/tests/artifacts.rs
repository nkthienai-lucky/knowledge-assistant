mod common;

use std::path::PathBuf;
use std::process::Command;

use common::{LONG, make_pdf};
use httpmock::prelude::*;
use ka_chunk::{Chunk, ChunkConfig};
use ka_ingest::artifacts::{DocMeta, d1_sql, doc_id_from_bytes, iso8601_utc};
use ka_ingest::embed::{EMBED_DIM, EmbedClient};
use ka_ingest::{IngestError, Opts, run};
use ka_pdf::Extractor;
use rusqlite::Connection;

const SCHEMA: &str = include_str!("../../../worker/migrations/0001_init.sql");

fn meta(id: &str) -> DocMeta {
    DocMeta {
        doc_id: id.into(),
        namespace: "corpus".into(),
        title: "Bob's \"book\"".into(),
        source: "local".into(),
        license: "test".into(),
        pages: 2,
    }
}

fn chunk(doc: &str, ordinal: u32, text: &str) -> Chunk {
    Chunk {
        id: format!("{doc}:{ordinal:05}"),
        doc_id: doc.into(),
        ordinal,
        page_start: 1,
        page_end: 2,
        text: text.into(),
    }
}

fn db() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    // D1 enforces foreign keys; rusqlite does not unless asked.
    c.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    c.execute_batch(SCHEMA).unwrap();
    c
}

fn count(c: &Connection, table: &str) -> i64 {
    c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

fn tmp(name: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("ka-ingest-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn sql_escapes_quotes() {
    let chunks = vec![chunk("d1", 0, "don't 'x'")];
    let sql = d1_sql(&meta("d1"), &chunks, "2026-12-02T00:00:00Z");
    assert!(sql.contains("don''t ''x''"), "{sql}");
    assert!(sql.contains("Bob''s \"book\""));
    let c = db();
    c.execute_batch(&sql).unwrap();
    let text: String = c
        .query_row("SELECT text FROM chunks WHERE id='d1:00000'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(text, "don't 'x'");
    let title: String = c
        .query_row("SELECT title FROM documents WHERE id='d1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(title, "Bob's \"book\"");
    let hit: String = c
        .query_row(
            "SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH 'don'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hit, "d1:00000");
}

#[test]
fn sql_is_idempotent_and_drops_stale_chunks() {
    let c = db();
    let three: Vec<Chunk> = (0..3)
        .map(|i| chunk("d1", i, &format!("alpha {i}")))
        .collect();
    let sql3 = d1_sql(&meta("d1"), &three, "2026-12-02T00:00:00Z");
    c.execute_batch(&sql3).unwrap();
    c.execute_batch(&sql3).unwrap();
    assert_eq!(count(&c, "documents"), 1);
    assert_eq!(count(&c, "chunks"), 3);
    assert_eq!(count(&c, "chunks_fts"), 3);

    // re-ingest with fewer chunks: nothing stale remains
    let sql1 = d1_sql(&meta("d1"), &three[..1], "2026-12-03T00:00:00Z");
    c.execute_batch(&sql1).unwrap();
    assert_eq!(count(&c, "documents"), 1);
    assert_eq!(count(&c, "chunks"), 1);
    assert_eq!(count(&c, "chunks_fts"), 1);
    let created: String = c
        .query_row("SELECT created_at FROM documents", [], |r| r.get(0))
        .unwrap();
    assert_eq!(created, "2026-12-03T00:00:00Z");

    // another document is untouched
    let other = d1_sql(
        &meta("d2"),
        &[chunk("d2", 0, "beta")],
        "2026-12-03T00:00:00Z",
    );
    c.execute_batch(&other).unwrap();
    c.execute_batch(&sql1).unwrap();
    assert_eq!(count(&c, "documents"), 2);
    assert_eq!(count(&c, "chunks"), 2);
    assert_eq!(count(&c, "chunks_fts"), 2);
}

#[test]
fn doc_id_is_first_16_hex_of_sha256() {
    assert_eq!(doc_id_from_bytes(b"abc"), "ba7816bf8f01cfea");
}

#[test]
fn iso8601_formats_utc() {
    assert_eq!(iso8601_utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(iso8601_utc(1_700_000_000), "2023-11-14T22:13:20Z");
    assert_eq!(iso8601_utc(1_782_950_400), "2026-07-02T00:00:00Z");
    assert_eq!(iso8601_utc(951_782_400), "2000-02-29T00:00:00Z");
}

fn opts(pdf: PathBuf, out: PathBuf, dry_run: bool) -> Opts {
    Opts {
        pdf,
        namespace: "corpus".into(),
        title: "T".into(),
        source: "local".into(),
        license: "test".into(),
        out,
        extractor: Extractor::Lopdf,
        dry_run,
        chunk: ChunkConfig {
            size_words: 20,
            overlap_words: 4,
        },
    }
}

fn mock_embedder(server: &MockServer) -> EmbedClient {
    // Always answers with exactly 3 vectors, so callers must produce 3 chunks.
    server.mock(|when, then| {
        when.method(POST)
            .path("/accounts/a/ai/run/@cf/qwen/qwen3-embedding-0.6b");
        then.status(200).body(
            serde_json::json!({"success": true, "result": {"data": vec![vec![0.5f32; EMBED_DIM]; 3]}})
                .to_string(),
        );
    });
    EmbedClient::new(&server.base_url(), "a", "tok")
}

#[test]
fn ndjson_shape() {
    let dir = tmp("ndjson");
    let pdf = dir.join("in.pdf");
    // 3 pages x 16 words = 48 words; window 20 / step 16 => 3 chunks.
    std::fs::write(&pdf, make_pdf(&[LONG, LONG, LONG])).unwrap();
    let out = dir.join("out");
    let server = MockServer::start();
    let client = mock_embedder(&server);
    let summary = run(&opts(pdf, out.clone(), false), Some(&client)).unwrap();
    let chunk_count = summary.chunks as usize;
    assert_eq!(chunk_count, 3, "{summary:?}");
    assert_eq!(summary.pages, 3);
    assert_eq!(summary.empty_pages, 0);

    let nd = std::fs::read_to_string(out.join("vectors.ndjson")).unwrap();
    let lines: Vec<&str> = nd.lines().collect();
    assert_eq!(lines.len(), chunk_count);
    for line in lines {
        let v: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(v["values"].as_array().unwrap().len(), 1024);
        assert!(v["id"].as_str().unwrap().len() <= 64);
        assert_eq!(v["namespace"], "corpus");
        let m = &v["metadata"];
        assert_eq!(m["doc_id"].as_str().unwrap(), summary.doc_id);
        assert!(m["page_start"].as_u64().unwrap() <= m["page_end"].as_u64().unwrap());
    }

    // d1.sql runs on the real schema and matches the chunk count
    let c = db();
    c.execute_batch(&std::fs::read_to_string(out.join("d1.sql")).unwrap())
        .unwrap();
    assert_eq!(count(&c, "chunks"), chunk_count as i64);
    assert_eq!(count(&c, "chunks_fts"), chunk_count as i64);
    assert!(!out.join("chunks.jsonl").exists());
}

#[test]
fn dry_run_skips_embedding() {
    let dir = tmp("dry");
    let pdf = dir.join("in.pdf");
    std::fs::write(&pdf, make_pdf(&[LONG, LONG])).unwrap();
    let out = dir.join("out");
    let summary = run(&opts(pdf, out.clone(), true), None).unwrap();
    let jsonl = std::fs::read_to_string(out.join("chunks.jsonl")).unwrap();
    assert_eq!(jsonl.lines().count(), summary.chunks as usize);
    let first: serde_json::Value = serde_json::from_str(jsonl.lines().next().unwrap()).unwrap();
    assert_eq!(first["doc_id"], summary.doc_id.as_str());
    assert!(!out.join("vectors.ndjson").exists());
}

#[test]
fn refuses_scanned_pdf() {
    let dir = tmp("scanned");
    let pdf = dir.join("blank.pdf");
    std::fs::write(&pdf, make_pdf(&["", "", ""])).unwrap();
    let err = run(&opts(pdf.clone(), dir.join("out"), true), None).unwrap_err();
    assert!(matches!(err, IngestError::Scanned { .. }), "{err:?}");
    assert!(err.to_string().contains("no text layer"));

    // CLI: nonzero exit and message on stderr, nothing written
    let out = Command::new(env!("CARGO_BIN_EXE_ka-ingest"))
        .args([
            "--namespace",
            "corpus",
            "--title",
            "T",
            "--source",
            "s",
            "--license",
            "l",
        ])
        .arg("--pdf")
        .arg(&pdf)
        .arg("--out")
        .arg(dir.join("cli-out"))
        .arg("--dry-run")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("no text layer"));
    assert!(!dir.join("cli-out").join("chunks.jsonl").exists());
}

#[test]
fn cli_dry_run_prints_summary() {
    let dir = tmp("cli");
    let pdf = dir.join("in.pdf");
    std::fs::write(&pdf, make_pdf(&[LONG, "", LONG])).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_ka-ingest"))
        .args([
            "--namespace",
            "corpus",
            "--title",
            "T",
            "--source",
            "s",
            "--license",
            "l",
        ])
        .arg("--pdf")
        .arg(&pdf)
        .arg("--out")
        .arg(dir.join("out"))
        .arg("--dry-run")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("doc_id"), "{stdout}");
    assert!(stdout.contains("pages: 3"), "{stdout}");
    assert!(stdout.contains("empty_pages: 1"), "{stdout}");
    assert!(stdout.contains("chunks: "), "{stdout}");
}

#[test]
fn missing_credentials_fail_without_dry_run() {
    let dir = tmp("nocreds");
    let pdf = dir.join("in.pdf");
    std::fs::write(&pdf, make_pdf(&[LONG])).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_ka-ingest"))
        .args([
            "--namespace",
            "corpus",
            "--title",
            "T",
            "--source",
            "s",
            "--license",
            "l",
        ])
        .arg("--pdf")
        .arg(&pdf)
        .arg("--out")
        .arg(dir.join("out"))
        .env_remove("CLOUDFLARE_API_TOKEN")
        .env_remove("CLOUDFLARE_ACCOUNT_ID")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("CLOUDFLARE_API_TOKEN"));
}

#[test]
fn dry_run_and_real_run_remove_each_others_stale_file() {
    let dir = tmp("stale");
    let pdf = dir.join("in.pdf");
    std::fs::write(&pdf, make_pdf(&[LONG, LONG, LONG])).unwrap();
    let out = dir.join("out");
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(out.join("vectors.ndjson"), "stale").unwrap();
    run(&opts(pdf.clone(), out.clone(), true), None).unwrap();
    assert!(out.join("chunks.jsonl").exists());
    assert!(!out.join("vectors.ndjson").exists());

    let server = MockServer::start();
    let client = mock_embedder(&server);
    run(&opts(pdf, out.clone(), false), Some(&client)).unwrap();
    assert!(out.join("vectors.ndjson").exists());
    assert!(!out.join("chunks.jsonl").exists());
}

#[test]
fn namespace_is_validated() {
    let dir = tmp("ns");
    let pdf = dir.join("in.pdf");
    std::fs::write(&pdf, make_pdf(&[LONG])).unwrap();
    let too_long = "a".repeat(65);
    for bad in [
        "",
        "Corpus",
        "has space",
        "a/b",
        "caf\u{e9}",
        too_long.as_str(),
    ] {
        let mut o = opts(pdf.clone(), dir.join("out"), true);
        o.namespace = bad.to_string();
        let err = run(&o, None).unwrap_err();
        assert!(
            matches!(err, IngestError::BadNamespace(_)),
            "{bad:?}: {err:?}"
        );
        assert!(err.to_string().contains("[a-z0-9_-]"));
    }
    assert!(
        !dir.join("out").exists(),
        "nothing written on bad namespace"
    );
    for good in ["corpus", "a", "my_ns-2", "a".repeat(64).as_str()] {
        let mut o = opts(pdf.clone(), dir.join("out"), true);
        o.namespace = good.to_string();
        run(&o, None).unwrap();
    }
}

#[test]
fn garbage_pdf_is_a_clean_error() {
    let dir = tmp("garbage");
    let pdf = dir.join("junk.pdf");
    std::fs::write(
        &pdf,
        b"%PDF-1.7\n\x00\xff\xfe not really a pdf \x01\x02 endobj xref",
    )
    .unwrap();
    for ex in [Extractor::Lopdf, Extractor::PdfExtract] {
        let mut o = opts(pdf.clone(), dir.join("out"), true);
        o.extractor = ex;
        let err = run(&o, None).unwrap_err();
        assert!(matches!(err, IngestError::Pdf(_)), "{ex:?}: {err:?}");
    }
    assert!(!dir.join("out").exists());
}

#[test]
fn vector_metadata_carries_text_unless_too_large() {
    use ka_ingest::artifacts::{MAX_META_TEXT_BYTES, vectors_ndjson};
    let mk = |i: u32, text: String| Chunk {
        id: format!("d:{i:05}"),
        doc_id: "d".into(),
        ordinal: i,
        page_start: 1,
        page_end: 2,
        text,
    };
    let chunks = vec![
        mk(0, "Tiếng Việt \"quoted\"\nline".into()),
        mk(1, "x".repeat(MAX_META_TEXT_BYTES + 1)),
    ];
    let nd = vectors_ndjson(
        "corpus",
        "CC-BY-4.0",
        &chunks,
        &[vec![0.0; 4], vec![0.0; 4]],
    );
    assert!(nd.contains("\"open_license\":true"));
    let rows: Vec<serde_json::Value> = nd
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(rows[0]["metadata"]["text"], "Tiếng Việt \"quoted\"\nline");
    assert!(
        rows[1]["metadata"].get("text").is_none(),
        "oversize text is left out"
    );
    assert!(rows[1]["metadata"]["page_end"] == 2);
}

#[test]
fn only_approved_open_licences_are_marked_open() {
    use ka_ingest::artifacts::is_open_license;
    for yes in ["CC-BY-4.0", "cc-by-sa-4.0", "CC0-1.0", "public-domain"] {
        assert!(is_open_license(yes), "{yes}");
    }
    for no in [
        "",
        "copyrighted; staging eval only",
        "CC-BY-NC-4.0",
        "see source",
        "CC-BY-4.0 (claimed)",
    ] {
        assert!(!is_open_license(no), "{no}");
    }
}
