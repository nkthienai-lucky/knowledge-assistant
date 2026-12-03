import type { StatsPayload } from "../api";

type Props = {
  open: boolean;
  onClose: () => void;
  healthOk: boolean | null;
  stats: StatsPayload | null;
  onRefresh: () => void;
};

export function MetricsModal({ open, onClose, healthOk, stats, onRefresh }: Props) {
  if (!open) return null;
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Trạng thái & Số liệu hệ thống">
      <div className="modal-card">
        <div className="modal-head">
          <h2>Giám sát Production (24h)</h2>
          <button type="button" className="btn-ghost" onClick={onClose}>
            Đóng
          </button>
        </div>
        <div className="stats-grid">
          <div className="stat-box">
            <span className="stat-label">Health</span>
            <strong>{healthOk === null ? "..." : healthOk ? "OK (200)" : "Lỗi"}</strong>
          </div>
          <div className="stat-box">
            <span className="stat-label">Requests (24h)</span>
            <strong>{stats?.requests24h ?? "—"}</strong>
          </div>
          <div className="stat-box">
            <span className="stat-label">Latency P50</span>
            <strong>{stats ? `${stats.p50Ms} ms` : "—"}</strong>
          </div>
          <div className="stat-box">
            <span className="stat-label">Latency P95</span>
            <strong>{stats ? `${stats.p95Ms} ms` : "—"}</strong>
          </div>
          <div className="stat-box">
            <span className="stat-label">Error rate</span>
            <strong>{stats ? `${(stats.errorRate * 100).toFixed(1)}%` : "—"}</strong>
          </div>
          <div className="stat-box">
            <span className="stat-label">Feedback (+/-)</span>
            <strong>{stats ? `${stats.feedbackUp} / ${stats.feedbackDown}` : "—"}</strong>
          </div>
        </div>
        <p className="muted">
          Tài liệu: {stats?.publicDocs ?? 0} công khai · {stats?.uploadedDocs ?? 0} phiên đang hoạt động. Trace chỉ ghi
          số liệu, không lưu nội dung câu hỏi.
        </p>
        <div className="modal-actions">
          <button type="button" className="btn-primary" onClick={onRefresh}>
            Làm mới
          </button>
        </div>
      </div>
    </div>
  );
}
