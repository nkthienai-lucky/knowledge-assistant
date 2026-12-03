//! `ka-ingest`: turn a PDF into Vectorize NDJSON and D1 SQL artifacts.

pub mod artifacts;
pub mod embed;

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use ka_chunk::{ChunkConfig, chunk_pages};
use ka_pdf::{Extractor, PdfError, extract_pages, quality};

use artifacts::{DocMeta, chunks_jsonl, d1_sql, doc_id_from_bytes, iso8601_utc, vectors_ndjson};
use embed::{EmbedClient, EmbedError, embed_batch};

#[derive(Debug, Clone)]
pub struct Opts {
    pub pdf: PathBuf,
    pub namespace: String,
    pub title: String,
    pub source: String,
    pub license: String,
    pub out: PathBuf,
    pub extractor: Extractor,
    pub dry_run: bool,
    pub chunk: ChunkConfig,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Summary {
    pub doc_id: String,
    pub pages: u32,
    pub empty_pages: u32,
    pub chunks: u32,
    pub out: PathBuf,
}

#[derive(Debug, thiserror::Error)]
pub enum IngestError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("cannot write {path}: {source}")]
    Write {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error(transparent)]
    Pdf(#[from] PdfError),
    #[error(
        "no text layer: {empty} of {pages} pages have almost no text (scanned PDF); OCR is not supported"
    )]
    Scanned { pages: u32, empty: u32 },
    #[error("invalid namespace {0:?}: must be 1-64 bytes of [a-z0-9_-]")]
    BadNamespace(String),
    #[error("no text chunks were produced from the PDF")]
    NoChunks,
    #[error("embedding credentials are required unless --dry-run is set")]
    NoEmbedClient,
    #[error(transparent)]
    Embed(#[from] EmbedError),
}

fn write(path: &Path, content: &str) -> Result<(), IngestError> {
    std::fs::write(path, content).map_err(|source| IngestError::Write {
        path: path.to_path_buf(),
        source,
    })
}

/// Namespace rule: 1..=64 bytes of `[a-z0-9_-]`.
pub fn validate_namespace(ns: &str) -> Result<(), IngestError> {
    let ok = !ns.is_empty()
        && ns.len() <= 64
        && ns
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
    if ok {
        Ok(())
    } else {
        Err(IngestError::BadNamespace(ns.to_string()))
    }
}

fn remove_stale(path: &Path) -> Result<(), IngestError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(IngestError::Write {
            path: path.to_path_buf(),
            source,
        }),
    }
}

/// Extract, chunk, (embed) and write artifacts. Nothing is written until the
/// PDF has passed the quality gate and, when not a dry run, embedding succeeded.
pub fn run(opts: &Opts, client: Option<&EmbedClient>) -> Result<Summary, IngestError> {
    validate_namespace(&opts.namespace)?;
    let bytes = std::fs::read(&opts.pdf).map_err(|source| IngestError::Read {
        path: opts.pdf.clone(),
        source,
    })?;
    let doc_id = doc_id_from_bytes(&bytes);
    let pages = extract_pages(&bytes, opts.extractor)?;
    let q = quality(&pages);
    if q.scanned {
        return Err(IngestError::Scanned {
            pages: q.pages,
            empty: q.empty_pages,
        });
    }
    let chunks = chunk_pages(&doc_id, &pages, &opts.chunk);
    if chunks.is_empty() {
        return Err(IngestError::NoChunks);
    }

    let vectors = if opts.dry_run {
        None
    } else {
        let client = client.ok_or(IngestError::NoEmbedClient)?;
        let texts: Vec<String> = chunks.iter().map(|c| c.text.clone()).collect();
        Some(embed_batch(client, &texts)?)
    };

    let meta = DocMeta {
        doc_id: doc_id.clone(),
        namespace: opts.namespace.clone(),
        title: opts.title.clone(),
        source: opts.source.clone(),
        license: opts.license.clone(),
        pages: q.pages,
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());

    std::fs::create_dir_all(&opts.out).map_err(|source| IngestError::Write {
        path: opts.out.clone(),
        source,
    })?;
    write(
        &opts.out.join("d1.sql"),
        &d1_sql(&meta, &chunks, &iso8601_utc(now)),
    )?;
    // A dry-run set and a real set never coexist in one directory.
    match vectors {
        Some(v) => {
            remove_stale(&opts.out.join("chunks.jsonl"))?;
            write(
                &opts.out.join("vectors.ndjson"),
                &vectors_ndjson(&opts.namespace, &opts.license, &chunks, &v),
            )?;
        }
        None => {
            remove_stale(&opts.out.join("vectors.ndjson"))?;
            write(&opts.out.join("chunks.jsonl"), &chunks_jsonl(&chunks))?;
        }
    }

    Ok(Summary {
        doc_id,
        pages: q.pages,
        empty_pages: q.empty_pages,
        chunks: chunks.len() as u32,
        out: opts.out.clone(),
    })
}
