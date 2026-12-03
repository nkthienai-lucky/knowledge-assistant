import { useState, type DragEvent } from "react";
import type { DocItem } from "../api";
import { PrivacyBanner } from "./PrivacyBanner";

type Props = {
  docs: DocItem[];
  scope: "all" | "public" | "session";
  onScopeChange: (s: "all" | "public" | "session") => void;
  onUploadPdf: (file: File) => Promise<void>;
  onDeleteDoc: (docId: string) => Promise<void>;
  uploadState: string | null;
  uploadError: string | null;
  open?: boolean;
  onClose?: () => void;
};

function DocFileIcon() {
  return (
    <svg className="doc-file-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 2.75h5.5L15.25 6.5v10.25a1 1 0 01-1 1h-8.5a1 1 0 01-1-1V3.75a1 1 0 011-1z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M11.5 2.75V6.5h3.75" />
    </svg>
  );
}

export function DocsSidebar({
  docs,
  scope,
  onScopeChange,
  onUploadPdf,
  onDeleteDoc,
  uploadState,
  uploadError,
  open = false,
  onClose,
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
    <aside className={open ? "sidebar open" : "sidebar"} aria-label="Quản lý tài liệu">
      <div className="drawer-head">
        <h2>Tài liệu</h2>
        {onClose && (
          <button type="button" className="icon-close" aria-label="Đóng danh sách tài liệu" onClick={onClose}>
            ×
          </button>
        )}
      </div>

      <div className="sidebar-scroll">
        <div className="sidebar-section">
          <h3 className="section-heading">Phạm vi tìm kiếm</h3>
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
          <h3 className="section-heading">Tải tài liệu PDF</h3>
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
            <svg className="dropzone-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 16V4m0 0l-4 4m4-4l4 4M4 17v1a2 2 0 002 2h12a2 2 0 002-2v-1" />
            </svg>
            <span>Kéo thả PDF hoặc bấm để chọn</span>
            <small>Tối đa 50 MB · 300 trang · Lưu 24 giờ</small>
          </label>
          {uploadState && <p className="status-ok">{uploadState}</p>}
          {uploadError && <p className="status-err">{uploadError}</p>}
        </div>

        <div className="sidebar-section">
          <h3 className="section-heading">Tài liệu của tôi ({sessionDocs.length}/3)</h3>
          {sessionDocs.length === 0 ? (
            <p className="muted">Chưa có tài liệu riêng nào trong phiên.</p>
          ) : (
            <ul className="doc-list">
              {sessionDocs.map((d) => (
                <li key={d.id} className="doc-item">
                  <DocFileIcon />
                  <div className="doc-info">
                    <div className="doc-title">{d.title}</div>
                    <div className="doc-meta">{d.pages} trang · Tự xoá 24h</div>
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
          <h3 className="section-heading">Tài liệu công khai ({publicDocs.length})</h3>
          <ul className="doc-list">
            {publicDocs.map((d) => (
              <li key={d.id} className="doc-item">
                <DocFileIcon />
                <div className="doc-info">
                  <div className="doc-title">{d.title}</div>
                  <div className="doc-meta">
                    {d.pages} trang
                    {d.source.startsWith("http") && (
                      <>
                        {" · "}
                        <a href={d.source} target="_blank" rel="noreferrer" title={d.license}>
                          Nguồn
                        </a>
                      </>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="sidebar-footer">
        <PrivacyBanner />
      </div>
    </aside>
  );
}
