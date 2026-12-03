//! Output artifacts: Vectorize NDJSON and the D1 SQL file.

use std::fmt::Write as _;

use ka_chunk::Chunk;
use serde::Serialize;
use sha2::{Digest, Sha256};

/// Document-level metadata for the `documents` row.
#[derive(Debug, Clone)]
pub struct DocMeta {
    pub doc_id: String,
    pub namespace: String,
    pub title: String,
    pub source: String,
    pub license: String,
    pub pages: u32,
}

/// First 16 hex chars of the SHA-256 of the file bytes.
pub fn doc_id_from_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest[..8].iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

#[derive(Serialize)]
struct VectorMeta<'a> {
    doc_id: &'a str,
    page_start: u32,
    page_end: u32,
    /// Chunk text, so the Worker can answer without a D1 lookup. Left out when it would
    /// push the metadata past the Vectorize 10 KiB limit; the Worker then falls back to D1.
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<&'a str>,
    /// True only for an approved open licence. The Worker sends text to a provider whose
    /// terms allow reuse of the input only when every passage carries it.
    open_license: bool,
}

/// Exact licence names accepted as open; anything else (including non-commercial) is not.
const OPEN_LICENSES: [&str; 4] = ["cc0-1.0", "cc-by-4.0", "cc-by-sa-4.0", "public-domain"];

pub fn is_open_license(license: &str) -> bool {
    OPEN_LICENSES.contains(&license.to_ascii_lowercase().as_str())
}

/// Vectorize allows 10 KiB of metadata per vector; keep room for the other fields.
pub const MAX_META_TEXT_BYTES: usize = 9 * 1024;

#[derive(Serialize)]
struct VectorLine<'a> {
    id: &'a str,
    namespace: &'a str,
    values: &'a [f32],
    metadata: VectorMeta<'a>,
}

/// One JSON object per line, in `wrangler vectorize insert --file` format.
pub fn vectors_ndjson(
    namespace: &str,
    license: &str,
    chunks: &[Chunk],
    vectors: &[Vec<f32>],
) -> String {
    assert_eq!(chunks.len(), vectors.len(), "one vector per chunk");
    let mut out = String::new();
    for (c, v) in chunks.iter().zip(vectors) {
        let line = VectorLine {
            id: &c.id,
            namespace,
            values: v,
            metadata: VectorMeta {
                doc_id: &c.doc_id,
                page_start: c.page_start,
                page_end: c.page_end,
                text: (c.text.len() <= MAX_META_TEXT_BYTES).then_some(c.text.as_str()),
                open_license: is_open_license(license),
            },
        };
        out.push_str(&serde_json::to_string(&line).expect("serializable"));
        out.push('\n');
    }
    out
}

/// One JSON chunk per line (used by `--dry-run`).
pub fn chunks_jsonl(chunks: &[Chunk]) -> String {
    let mut out = String::new();
    for c in chunks {
        out.push_str(&serde_json::to_string(c).expect("serializable"));
        out.push('\n');
    }
    out
}

/// SQL string literal: single quotes doubled, NUL bytes dropped.
pub fn sql_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\'' => out.push_str("''"),
            '\0' => {}
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

/// SQL that (re)loads one document. Re-running it is safe: existing rows for
/// `doc_id` are removed first (FTS rows, then chunks), so a shorter re-ingest
/// leaves nothing stale. One statement per line, one INSERT per row, no
/// transaction statements (D1 rejects them in files).
pub fn d1_sql(doc: &DocMeta, chunks: &[Chunk], created_at: &str) -> String {
    let id = sql_quote(&doc.doc_id);
    let ns = sql_quote(&doc.namespace);
    let mut s = String::new();
    let _ = writeln!(
        s,
        "DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = {id});"
    );
    let _ = writeln!(s, "DELETE FROM chunks WHERE doc_id = {id};");
    let _ = writeln!(
        s,
        "INSERT OR REPLACE INTO documents(id, namespace, title, source, license, pages, created_at) VALUES ({id}, {ns}, {}, {}, {}, {}, {});",
        sql_quote(&doc.title),
        sql_quote(&doc.source),
        sql_quote(&doc.license),
        doc.pages,
        sql_quote(created_at),
    );
    for c in chunks {
        let cid = sql_quote(&c.id);
        let text = sql_quote(&c.text);
        let _ = writeln!(
            s,
            "INSERT OR REPLACE INTO chunks(id, doc_id, namespace, ordinal, page_start, page_end, text) VALUES ({cid}, {id}, {ns}, {}, {}, {}, {text});",
            c.ordinal, c.page_start, c.page_end
        );
        let _ = writeln!(
            s,
            "INSERT INTO chunks_fts(chunk_id, namespace, text) VALUES ({cid}, {ns}, {text});"
        );
    }
    s
}

/// Seconds since the Unix epoch as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
pub fn iso8601_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    )
}
