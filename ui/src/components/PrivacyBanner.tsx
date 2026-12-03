export function PrivacyBanner() {
  return (
    <div className="privacy-banner" role="note" aria-label="Thông báo quyền riêng tư">
      <strong>Quyền riêng tư &amp; Xử lý dữ liệu:</strong> Câu hỏi trên <em>tài liệu công khai (CC BY 4.0)</em> được
      gửi tới Google Gemini Free tier. Tài liệu PDF bạn tự tải lên được tách chữ ngay trên trình duyệt bằng{" "}
      <code>ka-wasm</code>, cô lập theo phiên, tự xoá sau 24 giờ và <strong>không bao giờ</strong> gửi sang Google.
    </div>
  );
}
