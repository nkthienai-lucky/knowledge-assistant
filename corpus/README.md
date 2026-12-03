# Public demo corpus

Selected 2026-12-02 (Task 9). These are the documents the public demo is meant to use. **They are NOT loaded into production in M1**: production opens only in M3-M4, once Turnstile, quota and rate limit exist. PDFs are never committed (`*.pdf` is gitignored); download them from the source URLs and check the SHA-256 below.

Selection rules (design 7.4): text layer, at most 300 pages, a licence that allows redistribution and public display, stated by the source, and preferably Vietnamese. A file whose licence could not be verified was rejected.

## Selected

Both are Vietnamese, hosted on Zenodo. The licence is the structured licence field of the Zenodo record (read from the record page and the Zenodo API on 2026-12-02) and is also printed inside the PDF.

### 1. Phong trào Bình dân học vụ số

- Author: Lê Trung Nghĩa (InOER), published 2024-12-18, DOI 10.5281/zenodo.14515376
- Source: https://zenodo.org/records/14515376 (file `DigMassEdu_Movement.pdf`, 978,120 bytes)
- Licence: CC BY 4.0, https://creativecommons.org/licenses/by/4.0/legalcode . The PDF page 1 says "Giấy phép nội dung: CC BY 4.0 Quốc tế".
- SHA-256: `3a62210b70925942d0ea20d3302378728ce06c659fe6be4b9a8951bf13783f8a` (Zenodo MD5 `02d32f71d9961b376ec009a39ef9fee2` matches)
- `ka-ingest --dry-run`: doc_id `3a62210b70925942`, pages 20, empty pages 0, chunks 18
- Diacritics (`ka_pdf::check_diacritics`): passed, valid syllable ratio 0.979, 37,862 chars

### 2. Hướng dẫn cho người đào tạo Tài nguyên Giáo dục Mở (OER) V1.1: Khung năng lực Tài nguyên Giáo dục Mở

- Vietnamese translation by Lê Trung Nghĩa (InOER), published on Zenodo 2023-08-31, DOI 10.5281/zenodo.8337919, of the 2016 guide by Robert Grégoire, Papa Youga Dieng and an expert group of the Organisation internationale de la Francophonie (published by UNESCO, English original https://unesdoc.unesco.org/ark:/48223/pf0000266161 ).
- Source: https://zenodo.org/records/8337919 (file `266161eng_Vi-31082023.pdf`, 1,038,824 bytes)
- Licence: CC BY 4.0, https://creativecommons.org/licenses/by/4.0/legalcode . The PDF (p. 2-3) states "CC BY 4.0 Quốc tế" and that the original was published by the IOF under Creative Commons Attribution 4.0.
- SHA-256: `cf0db08e0585cef2bbd69677132573987853ea36b64e7dd792dc5cc21dd12b3d` (Zenodo MD5 `7981ec59efacdc918ff165279a0d51a2` matches)
- `ka-ingest --dry-run`: doc_id `cf0db08e0585cef2`, pages 99, empty pages 0, chunks 90
- Diacritics: passed, valid syllable ratio 0.989, 224,748 chars

Total: 119 pages, 108 chunks (about 2% of the ~4,880 1024-d vectors of the Vectorize free tier).

Attribution to show in the demo: author, title, source URL and "CC BY 4.0" for each document. Quoted excerpts are shown with the page they came from.

## Considered and not selected

All three have a Zenodo licence field, were downloaded and dry-run successfully (not scanned, diacritics passed); they are reserves, not rejects.

| Document | Record | Licence | Pages / chunks | Why not selected |
|---|---|---|---|---|
| Huấn luyện huấn luyện viên: Thực hành khai thác TNGDM (slides) | https://zenodo.org/records/10398390 | CC BY 4.0 (record only) | 25 / 11 | The PDF itself states no licence, and slides may embed third-party material; little text. |
| Khung năng lực TNGDM cho giảng viên V1.0 | https://zenodo.org/records/10130129 | CC BY-SA 4.0 (record and PDF p. 2) | 100 / 85 | Share-alike makes the licence terms of a derived index less clear; the same topic is already covered by document 2. |
| OpenStax and other English textbooks | not downloaded | CC BY 4.0 | - | Not needed once two Vietnamese documents passed; the Vietnamese ones also exercise the diacritics check. |

OpenStax Vietnamese translations on `oerrepository.ntt.edu.vn` were also seen in a web search (CC BY 4.0) but are 190-240 MB PDFs, over the size limit.

## Reproduce

```bash
mkdir -p /tmp/ka-corpus/digmassedu && cd /tmp/ka-corpus/digmassedu
curl -sSL -o DigMassEdu_Movement.pdf "https://zenodo.org/records/14515376/files/DigMassEdu_Movement.pdf?download=1"
sha256sum DigMassEdu_Movement.pdf    # must match the value above
cd -  # back to the repo
cargo run --release -p ka-ingest -- --pdf /tmp/ka-corpus/digmassedu/DigMassEdu_Movement.pdf \
  --namespace public --title "Phong trào Bình dân học vụ số" \
  --source https://zenodo.org/records/14515376 --license CC-BY-4.0 --out /tmp/ka-corpus-out/digmassedu --dry-run
```

`check_diacritics` has no CLI flag; it was run once with a throwaway binary outside the repo that calls `ka_pdf::extract_pages` (lopdf) and `ka_pdf::check_diacritics` on the joined page text.
