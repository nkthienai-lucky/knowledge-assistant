use std::sync::LazyLock;

use ka_chunk::Page;
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

/// A page with fewer characters than this counts as empty.
pub const EMPTY_PAGE_CHARS: usize = 50;
const MIN_RATIO: f64 = 0.9;
const MIN_TEXT_CHARS: usize = 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Quality {
    pub pages: u32,
    pub empty_pages: u32,
    /// More than half of the pages are empty: likely a scan, needs OCR.
    pub scanned: bool,
}

pub fn quality(pages: &[Page]) -> Quality {
    let total = pages.len() as u32;
    let empty = pages
        .iter()
        .filter(|p| p.text.chars().count() < EMPTY_PAGE_CHARS)
        .count() as u32;
    Quality {
        pages: total,
        empty_pages: empty,
        scanned: empty * 2 > total,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct DiacriticReport {
    pub valid_syllable_ratio: f64,
    pub text_chars: usize,
    pub passed: bool,
}

static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<!--.*?-->").unwrap());
static TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\b[^\s\d.,;:!?()\[\]{}"']+\b"#).unwrap());
static SYLLABLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-zÀ-ỹĐđ]+$").unwrap());

/// Port of `docs-qa/src/docsqa/corpus.py::check_diacritics` (without
/// `nfd_ratio`). Detects mojibake / broken Vietnamese text: the share of
/// whitespace-delimited tokens made only of Latin or Vietnamese letters must be
/// at least 0.9, and the text at least 1000 characters.
pub fn check_diacritics(text: &str) -> DiacriticReport {
    let normalized: String = text.nfc().collect();
    let visible = COMMENT.replace_all(&normalized, "");
    let text_chars = visible.trim().chars().count();
    let mut total = 0usize;
    let mut valid = 0usize;
    for m in TOKEN.find_iter(&visible) {
        total += 1;
        if SYLLABLE.is_match(m.as_str()) {
            valid += 1;
        }
    }
    if total == 0 {
        return DiacriticReport {
            valid_syllable_ratio: 0.0,
            text_chars,
            passed: false,
        };
    }
    let ratio = valid as f64 / total as f64;
    DiacriticReport {
        valid_syllable_ratio: ratio,
        text_chars,
        passed: ratio >= MIN_RATIO && text_chars >= MIN_TEXT_CHARS,
    }
}
