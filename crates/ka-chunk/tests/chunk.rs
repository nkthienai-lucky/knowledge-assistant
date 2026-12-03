use ka_chunk::{ChunkConfig, Page, chunk_pages, normalize_text};

fn page(number: u32, words: usize) -> Page {
    let text = (0..words)
        .map(|i| format!("w{i}"))
        .collect::<Vec<_>>()
        .join(" ");
    Page { number, text }
}

#[test]
fn window_and_overlap() {
    // 1200 words on page 1 -> chunks start at word 0, 448, 896
    let c = chunk_pages("abcd", &[page(1, 1200)], &ChunkConfig::default());
    assert_eq!(c.len(), 3);
    assert_eq!(c[0].text.split(' ').next(), Some("w0"));
    assert_eq!(c[1].text.split(' ').next(), Some("w448"));
    assert_eq!(c[2].text.split(' ').next(), Some("w896"));
    assert_eq!(c[0].text.split(' ').count(), 512);
    assert_eq!(c[2].text.split(' ').count(), 304);
}

#[test]
fn short_document_is_one_chunk() {
    let c = chunk_pages("abcd", &[page(1, 100)], &ChunkConfig::default());
    assert_eq!(c.len(), 1);
    assert_eq!(c[0].text.split(' ').count(), 100);
}

#[test]
fn trailing_chunk_inside_previous_is_dropped() {
    // 960 words: windows 0..512 and 448..960; a third at 896 would be fully covered.
    let c = chunk_pages("abcd", &[page(1, 960)], &ChunkConfig::default());
    assert_eq!(c.len(), 2);
}

#[test]
fn page_ranges_span_pages() {
    let c = chunk_pages(
        "abcd",
        &[page(3, 300), page(4, 300)],
        &ChunkConfig::default(),
    );
    assert_eq!(c.len(), 2);
    assert_eq!((c[0].page_start, c[0].page_end), (3, 4));
    // second chunk starts at word 448 (page 4) and ends at the last word (page 4)
    assert_eq!((c[1].page_start, c[1].page_end), (4, 4));
}

#[test]
fn ids_are_stable_and_short() {
    let c = chunk_pages("abcd", &[page(1, 1200)], &ChunkConfig::default());
    assert_eq!(c[0].id, "abcd:00000");
    assert_eq!(c[2].id, "abcd:00002");
    assert_eq!(c[2].ordinal, 2);
    let doc_id = "0123456789abcdef";
    for ch in chunk_pages(doc_id, &[page(1, 5000)], &ChunkConfig::default()) {
        assert!(ch.id.len() <= 64);
        assert_eq!(ch.doc_id, doc_id);
    }
}

#[test]
fn empty_pages_skipped() {
    let pages = [
        page(1, 10),
        Page {
            number: 2,
            text: "   \n\t ".into(),
        },
        page(3, 10),
    ];
    let c = chunk_pages("abcd", &pages, &ChunkConfig::default());
    assert_eq!(c.len(), 1);
    assert_eq!(c[0].text.split(' ').count(), 20);
    assert_eq!((c[0].page_start, c[0].page_end), (1, 3));
}

#[test]
fn nfc_nfd_same_text() {
    let nfc = "Tiếng Việt";
    let nfd = "Tie\u{302}\u{301}ng Vie\u{323}\u{302}t";
    assert_ne!(nfc, nfd);
    let a = chunk_pages(
        "abcd",
        &[Page {
            number: 1,
            text: nfc.into(),
        }],
        &ChunkConfig::default(),
    );
    let b = chunk_pages(
        "abcd",
        &[Page {
            number: 1,
            text: nfd.into(),
        }],
        &ChunkConfig::default(),
    );
    assert_eq!(a[0].text, b[0].text);
    assert_eq!(a[0].text, nfc);
}

#[test]
fn normalize_collapses_whitespace() {
    assert_eq!(normalize_text("  a \n\t b\u{a0}c  "), "a b c");
}

#[test]
fn no_pages_no_chunks() {
    assert!(chunk_pages("abcd", &[], &ChunkConfig::default()).is_empty());
}

#[test]
fn chunk_serializes_to_json() {
    let c = chunk_pages("abcd", &[page(7, 3)], &ChunkConfig::default());
    let v = serde_json::to_value(&c[0]).unwrap();
    assert_eq!(v["id"], "abcd:00000");
    assert_eq!(v["page_start"], 7);
}
