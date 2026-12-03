//! Browser WASM wrapper for client-side PDF text extraction and chunking.
//!
//! Runs `ka-pdf` (`lopdf`) and `ka-chunk` inside the visitor's browser so raw
//! PDFs never leave their machine.

use ka_chunk::{ChunkConfig, chunk_pages};
use ka_pdf::{Extractor, check_diacritics, extract_pages, quality};
use serde::Serialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::prelude::*;

pub const MAX_PDF_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_CHUNKS: usize = 400;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmChunk {
    pub id: String,
    pub ordinal: u32,
    pub page_start: u32,
    pub page_end: u32,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPdf {
    pub doc_id: String,
    pub pages: u32,
    pub empty_pages: u32,
    pub scanned: bool,
    pub diacritics_ok: bool,
    pub diacritics_ratio: f64,
    pub text_chars: usize,
    pub chunks: Vec<WasmChunk>,
}

fn doc_id_from_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// Pure Rust implementation of PDF -> chunks for unit testing and WASM export.
pub fn parse_pdf_to_chunks_rs(bytes: &[u8]) -> Result<ParsedPdf, String> {
    if bytes.is_empty() {
        return Err("PDF file is empty".to_string());
    }
    if bytes.len() > MAX_PDF_BYTES {
        return Err(format!("PDF exceeds 50 MB limit ({} bytes)", bytes.len()));
    }

    let pages = extract_pages(bytes, Extractor::Lopdf).map_err(|e| e.to_string())?;
    let q = quality(&pages);
    let doc_id = doc_id_from_bytes(bytes);

    let joined = pages
        .iter()
        .map(|p| p.text.as_str())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let dia = check_diacritics(&joined);

    if q.scanned {
        return Ok(ParsedPdf {
            doc_id,
            pages: q.pages,
            empty_pages: q.empty_pages,
            scanned: true,
            diacritics_ok: dia.passed,
            diacritics_ratio: dia.valid_syllable_ratio,
            text_chars: dia.text_chars,
            chunks: Vec::new(),
        });
    }

    let chunks = chunk_pages(&doc_id, &pages, &ChunkConfig::default());
    if chunks.is_empty() {
        return Err("PDF has no extractable text".to_string());
    }
    if chunks.len() > MAX_CHUNKS {
        return Err(format!(
            "PDF produces {} chunks (limit {MAX_CHUNKS})",
            chunks.len()
        ));
    }

    Ok(ParsedPdf {
        doc_id,
        pages: q.pages,
        empty_pages: q.empty_pages,
        scanned: false,
        diacritics_ok: dia.passed,
        diacritics_ratio: dia.valid_syllable_ratio,
        text_chars: dia.text_chars,
        chunks: chunks
            .into_iter()
            .map(|c| WasmChunk {
                id: c.id,
                ordinal: c.ordinal,
                page_start: c.page_start,
                page_end: c.page_end,
                text: c.text,
            })
            .collect(),
    })
}

/// Extract pages and word-window chunks from a PDF byte buffer in the browser.
#[wasm_bindgen]
pub fn parse_pdf_to_chunks(bytes: &[u8]) -> Result<JsValue, JsValue> {
    let parsed = parse_pdf_to_chunks_rs(bytes).map_err(|e| JsValue::from_str(&e))?;
    serde_wasm_bindgen::to_value(&parsed).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::content::{Content, Operation};
    use lopdf::{Document, Object, Stream, dictionary};

    fn make_pdf(page_texts: &[&str]) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let resources_id = doc.add_object(dictionary! {
            "Font" => dictionary! { "F1" => font_id },
        });
        let mut kids = Vec::new();
        for text in page_texts {
            let content = Content {
                operations: vec![
                    Operation::new("BT", vec![]),
                    Operation::new("Tf", vec!["F1".into(), 12.into()]),
                    Operation::new("Td", vec![50.into(), 700.into()]),
                    Operation::new("Tj", vec![Object::string_literal(*text)]),
                    Operation::new("ET", vec![]),
                ],
            };
            let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
            let page_id = doc.add_object(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => resources_id,
                "Contents" => content_id,
            });
            kids.push(page_id.into());
        }
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => kids,
                "Count" => page_texts.len() as i64,
            }),
        );
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    #[test]
    fn parses_valid_pdf_into_chunks() {
        let page = "Knowledge assistant retrieval augmented generation ".repeat(3);
        let bytes = make_pdf(&[&page, &page]);
        let parsed = parse_pdf_to_chunks_rs(&bytes).expect("should parse");
        assert!(!parsed.scanned);
        assert_eq!(parsed.pages, 2);
        assert_eq!(parsed.empty_pages, 0);
        assert_eq!(parsed.doc_id.len(), 16);
        assert_eq!(parsed.chunks.len(), 1);
        assert_eq!(parsed.chunks[0].page_start, 1);
        assert_eq!(parsed.chunks[0].page_end, 2);
    }

    #[test]
    fn flags_scanned_pdf() {
        let bytes = make_pdf(&["", "hi"]);
        let parsed = parse_pdf_to_chunks_rs(&bytes).expect("should return scanned report");
        assert!(parsed.scanned);
        assert!(parsed.chunks.is_empty());
    }

    #[test]
    fn rejects_invalid_pdf_bytes() {
        let err = parse_pdf_to_chunks_rs(b"not a pdf").unwrap_err();
        assert!(err.contains("cannot parse PDF"));
    }
}
