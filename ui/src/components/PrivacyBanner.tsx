import { useState } from "react";

export function PrivacyBanner() {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  return (
    <div className="privacy-banner" role="note" aria-label="Thông báo quyền riêng tư">
      <div className="privacy-content">
        <svg className="privacy-icon" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path
            fillRule="evenodd"
            d="M10 1.5l6.5 2.6v4.6c0 4.3-2.8 8.2-6.5 9.8-3.7-1.6-6.5-5.5-6.5-9.8V4.1L10 1.5zm3 6.2a.75.75 0 00-1.06-1.06L9.25 9.33 8.06 8.14A.75.75 0 007 9.2l1.72 1.72a.75.75 0 001.06 0l3.22-3.22z"
            clipRule="evenodd"
          />
        </svg>
        <span>
          <strong>Riêng tư &amp; Bảo mật:</strong> Tài liệu PDF bạn tải lên được xử lý trực tiếp trên thiết bị, tách
          biệt theo phiên và tự xoá sau 24 giờ.
        </span>
      </div>
      <button
        type="button"
        className="privacy-close"
        aria-label="Ẩn thông báo"
        onClick={() => setDismissed(true)}
      >
        ×
      </button>
    </div>
  );
}
