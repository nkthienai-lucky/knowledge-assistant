import type { RefObject } from "react";
import type { SourceCitation } from "../api";

type Props = {
  sources: SourceCitation[];
  activeIndex: number | null;
  onSelect: (n: number) => void;
  docTitles?: Record<string, string>;
  panelRef?: RefObject<HTMLElement | null>;
};

function cleanExcerpt(raw: string): string {
  return raw
    .replace(/[\uE000-\uF8FF\uFFFD]/g, "")
    .replace(/[-_]{4,}/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function SourcesPanel({ sources, activeIndex, onSelect, docTitles, panelRef }: Props) {
  return (
    <aside ref={panelRef} className="sources-panel" aria-label="Nguồn trích dẫn">
      <h2>Nguồn trích dẫn ({sources.length})</h2>
      {sources.length === 0 ? (
        <p className="muted">
          Khi trợ lý trả lời từ tài liệu, bấm vào số <code>[1]</code>, <code>[2]</code> để xem đoạn gốc và số trang PDF.
        </p>
      ) : (
        <ul className="source-list">
          {sources.map((s) => {
            const docTitle = docTitles?.[s.docId];
            return (
              <li
                key={`${s.chunkId}-${s.n}`}
                className={activeIndex === s.n ? "source-card active" : "source-card"}
                onClick={() => onSelect(s.n)}
              >
                <div className="source-head">
                  <span className="cite-badge">[{s.n}]</span>
                  <span>
                    Trang {s.pageStart === s.pageEnd ? s.pageStart : `${s.pageStart}–${s.pageEnd}`}
                  </span>
                </div>
                {docTitle && <div className="source-doc-title" title={docTitle}>{docTitle}</div>}
                <p className="source-excerpt">{cleanExcerpt(s.excerpt)}</p>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
