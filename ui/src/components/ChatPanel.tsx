import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { SourceCitation, ToolEvent } from "../api";

export type ChatTurn = {
  id: string;
  role: "user" | "assistant";
  content: string;
  tools?: ToolEvent[];
  sources?: SourceCitation[];
  traceId?: string;
  feedback?: "up" | "down";
  abstained?: boolean;
};

type Props = {
  turns: ChatTurn[];
  busy: boolean;
  invoiceAttached: { fileName: string; structured: Record<string, unknown> } | null;
  invoiceBusy: boolean;
  invoiceStatus: string | null;
  invoiceError: string | null;
  onWarmupInvoice: () => void;
  onAttachInvoice: (file: File) => Promise<void>;
  onClearInvoice: () => void;
  onSend: (question: string) => Promise<void>;
  onSelectCitation: (sources: SourceCitation[], n: number) => void;
  onFeedback: (turnId: string, traceId: string, rating: "up" | "down") => Promise<void>;
};

function renderCiteTokens(
  text: string,
  sources: SourceCitation[] | undefined,
  onSelect: (sources: SourceCitation[], n: number) => void,
  keyPrefix: string,
): ReactNode {
  if (!sources || sources.length === 0) return text;
  const parts = text.split(/(\[\d+\])/g);
  return parts.map((part, idx) => {
    const m = /^\[(\d+)\]$/.exec(part);
    if (!m) return <Fragment key={`${keyPrefix}-t-${idx}`}>{part}</Fragment>;
    const n = Number(m[1]);
    return (
      <button
        key={`${keyPrefix}-c-${idx}`}
        type="button"
        className="inline-cite"
        onClick={() => onSelect(sources, n)}
        title={`Xem nguồn [${n}]`}
      >
        {part}
      </button>
    );
  });
}

function renderAssistantContent(
  text: string,
  sources: SourceCitation[] | undefined,
  onSelect: (sources: SourceCitation[], n: number) => void,
): ReactNode {
  const segments = text.split(/(\*\*[^*\n]+?\*\*|`[^`\n]+?`)/g);
  return segments.map((seg, idx) => {
    if (seg.startsWith("**") && seg.endsWith("**") && seg.length > 4) {
      return <strong key={`b-${idx}`}>{renderCiteTokens(seg.slice(2, -2), sources, onSelect, `b-${idx}`)}</strong>;
    }
    if (seg.startsWith("`") && seg.endsWith("`") && seg.length > 2) {
      return <code key={`k-${idx}`}>{seg.slice(1, -1)}</code>;
    }
    return <Fragment key={`p-${idx}`}>{renderCiteTokens(seg, sources, onSelect, `p-${idx}`)}</Fragment>;
  });
}

function formatToolLabel(tool: ToolEvent): string {
  const running = tool.status === "running";
  if (tool.name === "search_documents") {
    if (running) return "Đang tra cứu tài liệu...";
    return tool.summary ? `Đã tra cứu tài liệu (${tool.summary})` : "Đã tra cứu tài liệu";
  }
  if (tool.name === "extract_invoice") {
    return running ? "Đang đọc ảnh hoá đơn..." : "Đã đọc dữ liệu hoá đơn";
  }
  if (tool.name === "calculate") {
    if (running) return "Đang tính toán...";
    return tool.summary ? `Đã tính toán (${tool.summary})` : "Đã tính toán";
  }
  return tool.summary ? `${tool.name}: ${tool.summary}` : tool.name;
}

export function ChatPanel({
  turns,
  busy,
  invoiceAttached,
  invoiceBusy,
  invoiceStatus,
  invoiceError,
  onWarmupInvoice,
  onAttachInvoice,
  onClearInvoice,
  onSend,
  onSelectCitation,
  onFeedback,
}: Props) {
  const [input, setInput] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (turns.length === 0) return;
    messagesEndRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [turns, busy]);

  const handleCopy = async (turnId: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedId(turnId);
      setTimeout(() => setCopiedId((prev) => (prev === turnId ? null : prev)), 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const q = input.trim();
    if (!q || busy) return;
    setInput("");
    await onSend(q);
  };

  return (
    <section className="chat-panel" aria-label="Hội thoại">
      <div className="messages">
        {turns.length === 0 && (
          <div className="empty-chat">
            <h3>Hỏi đáp tài liệu, tính toán &amp; trích hoá đơn</h3>
            <p>
              Thử hỏi về <em>Bình dân học vụ số</em>, <em>Tài nguyên giáo dục mở (OER)</em>, tải PDF của riêng bạn,
              đính kèm ảnh hoá đơn, hoặc yêu cầu tính toán.
            </p>
            <div className="quick-prompts">
              {[
                "Phong trào Bình dân học vụ số nhấn mạnh những mục tiêu gì?",
                "Tính (125000 * 3 + 45000) * 1.08",
                "Khung năng lực OER gồm những nhóm năng lực nào?",
              ].map((sample) => (
                <button key={sample} type="button" className="chip" onClick={() => onSend(sample)} disabled={busy}>
                  {sample}
                </button>
              ))}
            </div>
          </div>
        )}

        {turns.map((turn) => (
          <div key={turn.id} className={turn.role === "user" ? "msg msg-user" : "msg msg-assistant"}>
            {turn.tools && turn.tools.length > 0 && (
              <div className="tool-pills">
                {turn.tools.map((t) => (
                  <span key={t.id} className={t.status === "running" ? "tool-pill running" : "tool-pill"}>
                    <span className="tool-dot" aria-hidden="true" />
                    {formatToolLabel(t)}
                  </span>
                ))}
              </div>
            )}
            <div className="msg-body">
              {turn.role === "assistant" ? (
                turn.content ? (
                  renderAssistantContent(turn.content, turn.sources, onSelectCitation)
                ) : busy ? (
                  <span className="typing-dots" aria-label="Đang trả lời">
                    <span />
                    <span />
                    <span />
                  </span>
                ) : (
                  ""
                )
              ) : (
                turn.content
              )}
            </div>
            {turn.role === "assistant" && turn.traceId && (
              <div className="msg-actions">
                {turn.sources && turn.sources.length > 0 && (
                  <button
                    type="button"
                    className="btn-link"
                    onClick={() => onSelectCitation(turn.sources!, turn.sources![0].n)}
                  >
                    Xem {turn.sources.length} nguồn
                  </button>
                )}
                {turn.content && (
                  <button
                    type="button"
                    className={copiedId === turn.id ? "fb-btn active" : "fb-btn"}
                    onClick={() => void handleCopy(turn.id, turn.content)}
                  >
                    {copiedId === turn.id ? "Đã sao chép" : "Sao chép"}
                  </button>
                )}
                <button
                  type="button"
                  className={turn.feedback === "up" ? "fb-btn active" : "fb-btn"}
                  disabled={Boolean(turn.feedback)}
                  onClick={() => onFeedback(turn.id, turn.traceId!, "up")}
                >
                  Hữu ích
                </button>
                <button
                  type="button"
                  className={turn.feedback === "down" ? "fb-btn active-down" : "fb-btn"}
                  disabled={Boolean(turn.feedback)}
                  onClick={() => onFeedback(turn.id, turn.traceId!, "down")}
                >
                  Không đúng
                </button>
              </div>
            )}
          </div>
        ))}
        <div ref={messagesEndRef} aria-hidden="true" />
      </div>

      <form className="composer" onSubmit={submit}>
        {invoiceStatus && (
          <p className="status-ok composer-note" role="status">
            {invoiceStatus}
          </p>
        )}
        {invoiceError && (
          <p className="status-err composer-note" role="alert">
            {invoiceError}
          </p>
        )}
        {invoiceAttached && (
          <div className="attached-pill">
            <span>Hoá đơn đã trích: {invoiceAttached.fileName}</span>
            <button type="button" onClick={onClearInvoice}>
              ×
            </button>
          </div>
        )}
        <div className="composer-row">
          <label className="btn-attach" title="Đính kèm ảnh hoá đơn" onClick={onWarmupInvoice}>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              disabled={invoiceBusy || busy}
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) await onAttachInvoice(file);
              }}
            />
            <svg className="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <rect x="3" y="4" width="14" height="12" rx="2" />
              <circle cx="7.5" cy="8.5" r="1.2" fill="currentColor" stroke="none" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 14l3.5-3.5 2.5 2.5 2-2 2 3" />
            </svg>
            {invoiceBusy ? "Đang đọc ảnh..." : "Ảnh hoá đơn"}
          </label>
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Nhập câu hỏi của bạn..."
            disabled={busy}
            maxLength={1000}
          />
          <button type="submit" className="btn-primary" disabled={busy || !input.trim()}>
            {busy ? "Đang trả lời..." : "Gửi"}
          </button>
        </div>
      </form>
    </section>
  );
}
