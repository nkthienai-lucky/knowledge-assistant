import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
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

type InvoiceAttachment = {
  fileName: string;
  previewUrl?: string;
  structured: Record<string, unknown>;
};

type Props = {
  turns: ChatTurn[];
  busy: boolean;
  invoicePending: { fileName: string; previewUrl?: string } | null;
  invoiceAttached: InvoiceAttachment | null;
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

function formatInvoiceSummary(structured: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof structured.supplier_name === "string" && structured.supplier_name.trim()) {
    parts.push(structured.supplier_name.trim());
  }
  if (typeof structured.total_amount === "number" && Number.isFinite(structured.total_amount)) {
    const formatted = new Intl.NumberFormat("vi-VN").format(structured.total_amount);
    const cur = typeof structured.currency === "string" && structured.currency ? structured.currency : "VNĐ";
    parts.push(`${formatted} ${cur}`);
  }
  if (typeof structured.issue_date === "string" && structured.issue_date.trim()) {
    parts.push(structured.issue_date.trim());
  }
  return parts.join(" · ") || "Đã đọc xong dữ liệu hoá đơn";
}

const QUICK_PROMPTS = [
  {
    category: "Tài liệu mẫu",
    kind: "doc" as const,
    question: "Khung năng lực OER gồm những nhóm năng lực nào?",
  },
  {
    category: "Tài liệu mẫu",
    kind: "doc" as const,
    question: "Phong trào Bình dân học vụ số nhấn mạnh những mục tiêu gì?",
  },
  {
    category: "Tính toán nhanh",
    kind: "calc" as const,
    question: "Tính (125000 * 3 + 45000) * 1.08",
  },
];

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

function renderInline(
  text: string,
  sources: SourceCitation[] | undefined,
  onSelect: (sources: SourceCitation[], n: number) => void,
  prefix: string,
): ReactNode {
  const segments = text.split(/(\*\*[^*\n]+?\*\*|`[^`\n]+?`)/g);
  return segments.map((seg, idx) => {
    if (seg.startsWith("**") && seg.endsWith("**") && seg.length > 4) {
      return (
        <strong key={`${prefix}-b-${idx}`}>
          {renderCiteTokens(seg.slice(2, -2), sources, onSelect, `${prefix}-b-${idx}`)}
        </strong>
      );
    }
    if (seg.startsWith("`") && seg.endsWith("`") && seg.length > 2) {
      return <code key={`${prefix}-k-${idx}`}>{seg.slice(1, -1)}</code>;
    }
    return <Fragment key={`${prefix}-p-${idx}`}>{renderCiteTokens(seg, sources, onSelect, `${prefix}-p-${idx}`)}</Fragment>;
  });
}

function renderAssistantContent(
  text: string,
  sources: SourceCitation[] | undefined,
  onSelect: (sources: SourceCitation[], n: number) => void,
): ReactNode {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let ulItems: string[] = [];
  let olItems: { num: number; text: string }[] = [];
  let paraLines: string[] = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const idx = blocks.length;
    blocks.push(
      <p key={`p-${idx}`}>
        {paraLines.map((line, li) => (
          <Fragment key={li}>
            {li > 0 && <br />}
            {renderInline(line, sources, onSelect, `p-${idx}-${li}`)}
          </Fragment>
        ))}
      </p>,
    );
    paraLines = [];
  };

  const flushUl = () => {
    if (ulItems.length === 0) return;
    const idx = blocks.length;
    blocks.push(
      <ul key={`ul-${idx}`}>
        {ulItems.map((item, li) => (
          <li key={li}>{renderInline(item, sources, onSelect, `ul-${idx}-${li}`)}</li>
        ))}
      </ul>,
    );
    ulItems = [];
  };

  const flushOl = () => {
    if (olItems.length === 0) return;
    const idx = blocks.length;
    blocks.push(
      <ol key={`ol-${idx}`} start={olItems[0].num}>
        {olItems.map((item, li) => (
          <li key={li}>{renderInline(item.text, sources, onSelect, `ol-${idx}-${li}`)}</li>
        ))}
      </ol>,
    );
    olItems = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      flushPara();
      flushUl();
      flushOl();
      continue;
    }

    const heading = /^#{1,4}\s+(.+)$/.exec(line.trim());
    if (heading) {
      flushPara();
      flushUl();
      flushOl();
      const idx = blocks.length;
      blocks.push(<h4 key={`h-${idx}`}>{renderInline(heading[1], sources, onSelect, `h-${idx}`)}</h4>);
      continue;
    }

    const ulMatch = /^\s*(?:[-•]|\*(?!\*))\s+(.+)$/.exec(line);
    if (ulMatch) {
      flushPara();
      flushOl();
      ulItems.push(ulMatch[1]);
      continue;
    }

    const olMatch = /^\s*(\d+)\.\s+(.+)$/.exec(line);
    if (olMatch) {
      flushPara();
      flushUl();
      olItems.push({ num: Number(olMatch[1]), text: olMatch[2] });
      continue;
    }

    flushUl();
    flushOl();
    paraLines.push(line);
  }

  flushPara();
  flushUl();
  flushOl();

  return blocks.length > 0 ? blocks : renderInline(text, sources, onSelect, "raw");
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
  invoicePending,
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
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (turns.length === 0) return;
    messagesEndRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [turns, busy]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [input]);

  const sendCurrent = async () => {
    const q = input.trim();
    if (!q || busy) return;
    setInput("");
    await onSend(q);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await sendCurrent();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendCurrent();
    }
  };

  const handleCopy = async (turnId: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedId(turnId);
      setTimeout(() => setCopiedId((prev) => (prev === turnId ? null : prev)), 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <section className="chat-panel" aria-label="Hội thoại">
      <div className="messages">
        <div className="messages-inner">
          {turns.length === 0 && (
            <div className="empty-chat">
              <div className="hero-emblem" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l1.9 4.7L18.6 9.6l-4.7 1.9L12 16.2l-1.9-4.7L5.4 9.6l4.7-1.9L12 3z" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M18.5 16l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1z" />
                </svg>
              </div>
              <h2>Tôi có thể giúp gì cho bạn?</h2>
              <p>
                Hỏi đáp trên tài liệu PDF sẵn có hoặc file bạn tự tải lên, trích xuất hoá đơn và tính toán số liệu có
                trích dẫn từng trang.
              </p>
              <div className="prompt-cards">
                {QUICK_PROMPTS.map((item) => (
                  <button
                    key={item.question}
                    type="button"
                    className="prompt-card"
                    onClick={() => onSend(item.question)}
                    disabled={busy}
                  >
                    <span className="prompt-meta">
                      {item.kind === "doc" ? (
                        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 3h5l4 4v10a1 1 0 01-1 1H6a1 1 0 01-1-1V4a1 1 0 011-1z" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                          <rect x="4" y="2.5" width="12" height="15" rx="2" />
                          <path strokeLinecap="round" d="M7 6.5h6M7 10h2M11 10h2M7 13.5h2M11 13.5h2" />
                        </svg>
                      )}
                      {item.category}
                    </span>
                    <span className="prompt-title">{item.question}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {turns.map((turn, turnIdx) =>
            turn.role === "user" ? (
              <div key={turn.id} className="msg msg-user">
                <div className="msg-body">{turn.content}</div>
              </div>
            ) : (
              <div key={turn.id} className="msg msg-assistant">
                <div className="assistant-avatar" aria-hidden="true">
                  <svg viewBox="0 0 20 20" fill="currentColor">
                    <path d="M10 2.2l1.6 4 4 1.6-4 1.6-1.6 4-1.6-4-4-1.6 4-1.6 1.6-4z" />
                  </svg>
                </div>
                <div className="assistant-main">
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
                    {turn.content ? (
                      renderAssistantContent(turn.content, turn.sources, onSelectCitation)
                    ) : busy ? (
                      <span className="typing-dots" aria-label="Đang trả lời">
                        <span />
                        <span />
                        <span />
                      </span>
                    ) : (
                      ""
                    )}
                  </div>
                  {turn.traceId && (!busy || turnIdx < turns.length - 1) && (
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
              </div>
            ),
          )}
          <div ref={messagesEndRef} aria-hidden="true" />
        </div>
      </div>

      <form className="composer-wrap" onSubmit={submit}>
        <div className="composer-box">
          {invoiceBusy && invoicePending && (
            <div className="invoice-preview-card loading" role="status">
              {invoicePending.previewUrl && (
                <img src={invoicePending.previewUrl} alt={invoicePending.fileName} className="invoice-thumb" />
              )}
              <div className="invoice-preview-info">
                <div className="invoice-preview-title">{invoicePending.fileName}</div>
                <div className="invoice-preview-meta">{invoiceStatus ?? "Đang đọc ảnh hoá đơn..."}</div>
                <div className="invoice-loading-bar" aria-hidden="true" />
              </div>
            </div>
          )}
          {!invoiceBusy && invoiceStatus && (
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
            <div className="invoice-preview-card">
              {invoiceAttached.previewUrl && (
                <img src={invoiceAttached.previewUrl} alt={invoiceAttached.fileName} className="invoice-thumb" />
              )}
              <div className="invoice-preview-info">
                <div className="invoice-preview-title">Hoá đơn đã trích: {invoiceAttached.fileName}</div>
                <div className="invoice-preview-meta">{formatInvoiceSummary(invoiceAttached.structured)}</div>
              </div>
              <button type="button" className="invoice-clear-btn" aria-label="Bỏ đính kèm hoá đơn" onClick={onClearInvoice}>
                ×
              </button>
            </div>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Nhập câu hỏi của bạn..."
            disabled={busy}
            maxLength={1000}
          />
          <div className="composer-toolbar">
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
            <button type="submit" className="btn-primary" disabled={busy || !input.trim()}>
              {busy ? (
                "Đang trả lời..."
              ) : (
                <>
                  Gửi
                  <svg className="btn-send-icon" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                    <path d="M3.2 4.3a.75.75 0 01.82-.15l12.5 5.25a.75.75 0 010 1.38l-12.5 5.25a.75.75 0 01-1.02-.88L4.45 10.75H9.5a.75.75 0 000-1.5H4.45L3 4.85a.75.75 0 01.2-.55z" />
                  </svg>
                </>
              )}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
