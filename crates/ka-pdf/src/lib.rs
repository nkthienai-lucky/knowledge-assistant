//! Per-page PDF text extraction and quality gates.
//!
//! Library panics (both PDF crates can panic on malformed input) are caught
//! and reported as [`PdfError::Parse`].

pub mod quality;

use std::panic::{AssertUnwindSafe, catch_unwind};

pub use ka_chunk::Page;
use ka_chunk::normalize_text;
pub use quality::{DiacriticReport, Quality, check_diacritics, quality};

/// Which PDF library extracts the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Extractor {
    #[default]
    Lopdf,
    PdfExtract,
}

#[derive(Debug, thiserror::Error)]
pub enum PdfError {
    #[error("cannot parse PDF: {0}")]
    Parse(String),
    #[error("PDF is encrypted")]
    Encrypted,
    #[error("PDF has too many pages: {0} (limit {MAX_PAGES})")]
    TooManyPages(u32),
}

/// Upper bound on pages accepted per document.
pub const MAX_PAGES: u32 = 300;

/// Extract one [`Page`] per PDF page (1-based `number`, text already passed
/// through `normalize_text`).
pub fn extract_pages(bytes: &[u8], ex: Extractor) -> Result<Vec<Page>, PdfError> {
    let texts = catch_unwind(AssertUnwindSafe(|| match ex {
        Extractor::Lopdf => extract_lopdf(bytes),
        Extractor::PdfExtract => extract_pdf_extract(bytes),
    }))
    .unwrap_or_else(|payload| {
        let msg = payload
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic in PDF library".to_string());
        Err(PdfError::Parse(format!("panic: {msg}")))
    })?;

    let count = texts.len() as u32;
    if count > MAX_PAGES {
        return Err(PdfError::TooManyPages(count));
    }
    Ok(texts
        .into_iter()
        .enumerate()
        .map(|(i, t)| Page {
            number: i as u32 + 1,
            text: normalize_text(&t),
        })
        .collect())
}

fn extract_lopdf(bytes: &[u8]) -> Result<Vec<String>, PdfError> {
    let doc = lopdf::Document::load_mem(bytes).map_err(|e| PdfError::Parse(e.to_string()))?;
    if doc.is_encrypted() {
        return Err(PdfError::Encrypted);
    }
    let numbers: Vec<u32> = doc.get_pages().keys().copied().collect();
    if numbers.len() as u32 > MAX_PAGES {
        return Err(PdfError::TooManyPages(numbers.len() as u32));
    }
    // A page whose text cannot be decoded yields empty text, so the quality
    // gate sees it as an empty page instead of the whole book failing.
    Ok(numbers
        .iter()
        .map(|n| doc.extract_text(&[*n]).unwrap_or_default())
        .collect())
}

#[cfg(feature = "pdf-extract")]
fn extract_pdf_extract(bytes: &[u8]) -> Result<Vec<String>, PdfError> {
    pdf_extract::extract_text_from_mem_by_pages(bytes).map_err(|e| PdfError::Parse(e.to_string()))
}

#[cfg(not(feature = "pdf-extract"))]
fn extract_pdf_extract(_bytes: &[u8]) -> Result<Vec<String>, PdfError> {
    Err(PdfError::Parse(
        "pdf-extract feature is disabled in this build".to_string(),
    ))
}
