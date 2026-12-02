//! Page-aware word-window chunker.
//!
//! Pages are normalized (NFC, whitespace collapsed), flattened into one word
//! stream tagged with page numbers, then cut into overlapping windows. Each
//! chunk records the page range of its first and last word.

use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

/// One page of extracted text.
#[derive(Debug, Clone, PartialEq)]
pub struct Page {
    pub number: u32,
    pub text: String,
}

/// Window size and overlap, both counted in words.
#[derive(Debug, Clone, PartialEq)]
pub struct ChunkConfig {
    pub size_words: usize,
    pub overlap_words: usize,
}

impl Default for ChunkConfig {
    fn default() -> Self {
        Self {
            size_words: 512,
            overlap_words: 64,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Chunk {
    /// `"{doc_id}:{ordinal:05}"`.
    pub id: String,
    pub doc_id: String,
    pub ordinal: u32,
    pub page_start: u32,
    pub page_end: u32,
    pub text: String,
}

/// NFC-normalize, collapse every whitespace run to one space, and trim.
pub fn normalize_text(s: &str) -> String {
    let nfc: String = s.nfc().collect();
    nfc.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Split `pages` into overlapping word windows.
///
/// The window advances by `size_words - overlap_words` (at least 1). Pages with
/// no words contribute nothing. The last chunk may be shorter than the window;
/// a trailing window whose words are all already in the previous chunk is never
/// emitted.
pub fn chunk_pages(doc_id: &str, pages: &[Page], cfg: &ChunkConfig) -> Vec<Chunk> {
    let normalized: Vec<(u32, String)> = pages
        .iter()
        .map(|p| (p.number, normalize_text(&p.text)))
        .collect();
    let words: Vec<(&str, u32)> = normalized
        .iter()
        .flat_map(|(n, t)| t.split(' ').filter(|w| !w.is_empty()).map(move |w| (w, *n)))
        .collect();

    if words.is_empty() || cfg.size_words == 0 {
        return Vec::new();
    }

    let step = cfg.size_words.saturating_sub(cfg.overlap_words).max(1);
    let mut chunks = Vec::new();
    let mut start = 0;
    loop {
        let end = (start + cfg.size_words).min(words.len());
        let slice = &words[start..end];
        let ordinal = chunks.len() as u32;
        chunks.push(Chunk {
            id: format!("{doc_id}:{ordinal:05}"),
            doc_id: doc_id.to_string(),
            ordinal,
            page_start: slice[0].1,
            page_end: slice[slice.len() - 1].1,
            text: slice.iter().map(|(w, _)| *w).collect::<Vec<_>>().join(" "),
        });
        if end == words.len() {
            break;
        }
        start += step;
    }
    chunks
}
