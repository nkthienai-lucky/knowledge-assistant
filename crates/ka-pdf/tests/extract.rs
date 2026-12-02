use ka_pdf::{Extractor, PdfError, check_diacritics, extract_pages, quality};
use lopdf::content::{Content, Operation};
use lopdf::{Document, Object, Stream, dictionary};

/// Build an in-memory PDF with one page per entry (empty string = blank page).
fn make_pdf(pages: &[&str]) -> Vec<u8> {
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
    for text in pages {
        let mut ops = Vec::new();
        if !text.is_empty() {
            ops.push(Operation::new("BT", vec![]));
            ops.push(Operation::new("Tf", vec!["F1".into(), 12.into()]));
            ops.push(Operation::new("Td", vec![50.into(), 700.into()]));
            ops.push(Operation::new("Tj", vec![Object::string_literal(*text)]));
            ops.push(Operation::new("ET", vec![]));
        }
        let content = Content { operations: ops };
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "Contents" => content_id,
            "Resources" => resources_id,
            "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()],
        });
        kids.push(Object::Reference(page_id));
    }
    let count = kids.len() as i64;
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => count,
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
fn pages_are_one_based() {
    let p = extract_pages(&make_pdf(&["alpha", "beta"]), Extractor::Lopdf).unwrap();
    assert_eq!(p.len(), 2);
    assert_eq!((p[0].number, p[1].number), (1, 2));
    assert!(p[0].text.contains("alpha"));
    assert!(p[1].text.contains("beta"));
}

#[test]
fn both_extractors_agree_on_simple_text() {
    let pdf = make_pdf(&["hello world"]);
    let words = |ex| -> Vec<String> {
        let p = extract_pages(&pdf, ex).unwrap();
        p[0].text.split_whitespace().map(str::to_string).collect()
    };
    let a = words(Extractor::Lopdf);
    let b = words(Extractor::PdfExtract);
    assert_eq!(a, vec!["hello", "world"]);
    assert_eq!(a, b);
}

#[test]
fn corrupt_bytes_is_error_not_panic() {
    for ex in [Extractor::Lopdf, Extractor::PdfExtract] {
        assert!(matches!(
            extract_pages(b"not a pdf", ex),
            Err(PdfError::Parse(_))
        ));
    }
}

#[test]
fn blank_pdf_is_scanned() {
    let p = extract_pages(&make_pdf(&["", "", "x"]), Extractor::Lopdf).unwrap();
    let q = quality(&p);
    assert_eq!((q.pages, q.empty_pages), (3, 3));
    assert!(q.scanned);
}

#[test]
fn text_pdf_is_not_scanned() {
    let long = "word ".repeat(20);
    let p = extract_pages(&make_pdf(&[&long, &long, ""]), Extractor::Lopdf).unwrap();
    let q = quality(&p);
    assert_eq!((q.pages, q.empty_pages), (3, 1));
    assert!(!q.scanned);
}

#[test]
fn exactly_half_empty_is_not_scanned() {
    let long = "word ".repeat(20);
    let p = extract_pages(&make_pdf(&[&long, ""]), Extractor::Lopdf).unwrap();
    assert!(!quality(&p).scanned);
}

#[test]
fn too_many_pages() {
    let pages = vec!["a"; 301];
    let pdf = make_pdf(&pages);
    for ex in [Extractor::Lopdf, Extractor::PdfExtract] {
        assert!(matches!(
            extract_pages(&pdf, ex),
            Err(PdfError::TooManyPages(301))
        ));
    }
}

#[test]
fn exactly_300_pages_is_ok() {
    let pages = vec!["a"; 300];
    assert_eq!(
        extract_pages(&make_pdf(&pages), Extractor::Lopdf)
            .unwrap()
            .len(),
        300
    );
}

#[test]
fn diacritics_match_docs_qa() {
    let good = "Tiếng Việt là ngôn ngữ của người Việt Nam. ".repeat(40);
    let r = check_diacritics(&good);
    assert!(r.text_chars >= 1000);
    assert!(
        r.valid_syllable_ratio >= 0.9,
        "ratio {}",
        r.valid_syllable_ratio
    );
    assert!(r.passed);

    // Real mojibake: replacement chars, and UTF-8 bytes decoded as Latin-1.
    // Values below were produced by the Python reference (docs-qa corpus.py).
    let replaced = "Ti\u{fffd}ng Vi\u{fffd}t l\u{fffd} ng\u{fffd}n ng\u{fffd} c\u{fffd}a ng\u{fffd}\u{fffd}i Vi\u{fffd}t Nam. ".repeat(40);
    let r = check_diacritics(&replaced);
    assert_eq!(r.text_chars, 1719);
    assert!(
        (r.valid_syllable_ratio - 1.0 / 3.0).abs() < 1e-9,
        "ratio {}",
        r.valid_syllable_ratio
    );
    assert!(!r.passed);

    let latin1 = "Tiáº¿ng Viá»‡t lÃ  ngÃ´n ngá»¯ cá»§a ngÆ°á»i Viá»‡t Nam. ".repeat(40);
    let r = check_diacritics(&latin1);
    assert_eq!(r.text_chars, 2279);
    assert!(
        (r.valid_syllable_ratio - 1.0 / 3.0).abs() < 1e-9,
        "ratio {}",
        r.valid_syllable_ratio
    );
    assert!(!r.passed);
}

#[test]
fn literal_question_mark_is_a_separator_like_python() {
    // Parity with the reference: `?` is excluded from tokens, so "Ti?ng"
    // splits into the valid tokens "Ti" and "ng". Python gives ratio 1.0, passed.
    let r = check_diacritics(&"Ti?ng Vi?t l? ng?n ng? c?a ng??i Vi?t Nam. ".repeat(40));
    assert_eq!(r.text_chars, 1719);
    assert_eq!(r.valid_syllable_ratio, 1.0);
    assert!(r.passed);
}

#[test]
fn diacritics_nfd_input_is_normalized() {
    // NFD-decomposed "Tiếng Việt" must be treated the same as NFC.
    let nfd =
        "Tie\u{302}\u{301}ng Vie\u{323}\u{302}t la\u{300} ngo\u{302}n ngu\u{303}. ".repeat(60);
    assert!(check_diacritics(&nfd).passed);
}

#[test]
fn diacritics_edge_cases() {
    let r = check_diacritics("");
    assert_eq!(
        (r.valid_syllable_ratio, r.text_chars, r.passed),
        (0.0, 0, false)
    );
    // short but clean text: ratio ok, below min chars
    let r = check_diacritics("Xin chào các bạn");
    assert!(r.valid_syllable_ratio >= 0.9);
    assert!(!r.passed);
    // HTML comments are not visible text
    let r = check_diacritics(&format!("<!-- {} -->abc", "x".repeat(2000)));
    assert_eq!(r.text_chars, 3);
}

#[test]
#[ignore]
fn real_book() {
    let path = std::env::var("KA_BOOK_PDF").expect("set KA_BOOK_PDF");
    let bytes = std::fs::read(path).unwrap();
    let p = extract_pages(&bytes, Extractor::Lopdf).unwrap();
    assert_eq!(p.len(), 265);
    assert_eq!(
        p.iter().filter(|x| x.text.chars().count() >= 50).count(),
        263
    );
    let q = quality(&p);
    assert!(!q.scanned);
}
