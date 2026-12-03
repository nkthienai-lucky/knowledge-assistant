import { useState, type DragEvent } from "react";
import type { DocItem } from "../api";

type Props = {
  docs: DocItem[];
  scope: "all" | "public" | "session";
  onScopeChange: (s: "all" | "public" | "session") => void;
  onUploadPdf: (file: File) => Promise<void>;
  onDeleteDoc: (docId: string) => Promise<void>;
  uploadState: string | null;
  uploadError: string | null;
};

export function DocsSidebar({
  docs,
  scope,
  onScopeChange,
  onUploadPdf,
  onDeleteDoc,
  uploadState,
  uploadError,
}: Props) {
  const [dragging, setDragging] = useState(false);

  const publicDocs = docs.filter((d) => d.scope === "public");
  const sessionDocs = docs.filter((d) => d.scope === "session");

  const handleDrop = async (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) await onUploadPdf(file);
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-section">
        <h2>Phạm vi tìm kiếm</h2>
        <div className="scope-tabs" role="tablist" aria-label="Phạm vi tài liệu">
          {(
            [
              ["all", "Tất cả"],
              ["public", "Công khai"],
              ["session", "Của tôi"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              role="tab"
              aria-selected={scope === val}
              className={scope === val ? "scope-btn active" : "scope-btn"}
              onClick={() => onScopeChange(val)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="sidebar-section">
        <h2>Tải PDF của bạn (WASM)</h2>
        <label
          className={dragging ? "dropzone dragging" : "dropzone"}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          <input
            type="file"
            accept="application/pdf,.pdf"
            hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) await onUploadPdf(file);
            }}
          />
          <span>Kéo thả PDF hoặc bấm để chọn</span>
          <small>Tối đa 50 MB · 300 trang · Tự xoá sau 24 giờ</small>
        </label>
        {uploadState && <p className="status-ok">{uploadState}</p>}
        {uploadError && <p className="status-err">{uploadError}</p>}
      </div>

      <div className="sidebar-section">
        <h3>Tài liệu của tôi ({sessionDocs.length}/3)</h3>
        {sessionDocs.length === 0 ? (
          <p className="muted">Chưa có tài liệu riêng nào trong phiên.</p>
        ) : (
          <ul className="doc-list">
            {sessionDocs.map((d) => (
              <li key={d.id} className="doc-item">
                <div>
                  <div className="doc-title">{d.title}</div>
                  <div className="doc-meta">
                    {d.pages} trang · Tự xoá 24h
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-del"
                  aria-label={`Xoá ${d.title}`}
                  onClick={() => onDeleteDoc(d.id)}
                >
                  Xoá
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="sidebar-section">
        <h3>Tài liệu công khai ({publicDocs.length})</h3>
        <ul className="doc-list">
          {publicDocs.map((d) => (
            <li key={d.id} className="doc-item">
              <div>
                <div className="doc-title">{d.title}</div>
                <div className="doc-meta">
                  {d.pages} trang · {d.license}{" "}
                  {d.source.startsWith("http") && (
                    <a href={d.source} target="_blank" rel="noreferrer">
                      Nguồn
                    </a>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}
