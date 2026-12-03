import { useCallback, useEffect, useRef, useState } from "react";
import {
  analyzeInvoice,
  deleteDoc,
  fetchHealthAndStats,
  initSession,
  listDocs,
  sendFeedback,
  streamChat,
  uploadDocBatches,
  warmupInvoice,
  type DocItem,
  type SourceCitation,
  type StatsPayload,
} from "./api";
import { ChatPanel, type ChatTurn } from "./components/ChatPanel";
import { DocsSidebar } from "./components/DocsSidebar";
import { MetricsModal } from "./components/MetricsModal";
import { SourcesPanel } from "./components/SourcesPanel";
import { parsePdfInBrowser } from "./wasm";

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? "");
      const comma = res.indexOf(",");
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("File read error"));
    reader.readAsDataURL(file);
  });
}

function isRetryableInvoiceError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const status = (err as Error & { status?: number }).status;
  if (status === 502 || status === 504) return true;
  return /vision_unreachable|\b502\b|\b504\b|Failed to fetch/i.test(err.message);
}

type SavedChatState = {
  conversationId?: string;
  scope: "all" | "public" | "session";
  turns: ChatTurn[];
  activeSources: SourceCitation[];
  activeCitationN: number | null;
};

const STORAGE_KEY = "ka_chat_state_v1";

function loadSavedChat(): SavedChatState | null {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedChatState>;
    const scope = parsed.scope === "public" || parsed.scope === "session" ? parsed.scope : "all";
    const turns = Array.isArray(parsed.turns)
      ? parsed.turns.filter((t) => t && (t.role === "user" || t.content)).slice(-40)
      : [];
    const activeSources = Array.isArray(parsed.activeSources) ? parsed.activeSources : [];
    const activeCitationN = typeof parsed.activeCitationN === "number" ? parsed.activeCitationN : null;
    return {
      conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId : undefined,
      scope,
      turns,
      activeSources,
      activeCitationN,
    };
  } catch {
    return null;
  }
}

function saveChatState(state: SavedChatState): void {
  try {
    const cleanedTurns = state.turns.filter((t) => t.role === "user" || t.content).slice(-40);
    if (cleanedTurns.length === 0 && !state.conversationId && state.scope === "all") {
      window.sessionStorage.removeItem(STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...state, turns: cleanedTurns }),
    );
  } catch {
    // Ignore storage quota / private mode restrictions.
  }
}

type AppProps = {
  parsePdf?: typeof parsePdfInBrowser;
  invoiceRetryDelayMs?: number;
};

export function App({ parsePdf = parsePdfInBrowser, invoiceRetryDelayMs = 3000 }: AppProps) {
  const [savedInit] = useState<SavedChatState | null>(() => loadSavedChat());
  const [docs, setDocs] = useState<DocItem[]>([]);
  const [scope, setScope] = useState<"all" | "public" | "session">(savedInit?.scope ?? "all");
  const [turns, setTurns] = useState<ChatTurn[]>(savedInit?.turns ?? []);
  const [conversationId, setConversationId] = useState<string | undefined>(savedInit?.conversationId);
  const [busy, setBusy] = useState(false);

  const [uploadState, setUploadState] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [invoiceBusy, setInvoiceBusy] = useState(false);
  const [invoiceStatus, setInvoiceStatus] = useState<string | null>(null);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  const [invoicePending, setInvoicePending] = useState<{ fileName: string; previewUrl?: string } | null>(null);
  const [invoiceAttached, setInvoiceAttached] = useState<{
    fileName: string;
    previewUrl?: string;
    structured: Record<string, unknown>;
  } | null>(null);

  const [activeSources, setActiveSources] = useState<SourceCitation[]>(savedInit?.activeSources ?? []);
  const [activeCitationN, setActiveCitationN] = useState<number | null>(savedInit?.activeCitationN ?? null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(
    Boolean(
      savedInit?.activeSources?.length &&
        (typeof window === "undefined" || window.innerWidth > 980),
    ),
  );

  const [metricsOpen, setMetricsOpen] = useState(false);
  const [healthOk, setHealthOk] = useState<boolean | null>(null);
  const [stats, setStats] = useState<StatsPayload | null>(null);
  const sourcesRef = useRef<HTMLElement | null>(null);
  const invoiceUrlRef = useRef<string | null>(null);
  const showAdmin =
    typeof window !== "undefined" &&
    (new URLSearchParams(window.location.search).has("admin") ||
      new URLSearchParams(window.location.search).has("debug"));

  const refreshDocs = useCallback(async () => {
    const d = await listDocs();
    setDocs(d);
    return d;
  }, []);

  const refreshStats = useCallback(async () => {
    try {
      const res = await fetchHealthAndStats();
      setHealthOk(res.ok);
      setStats(res.stats);
    } catch {
      setHealthOk(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        await initSession();
      } catch {
        // Keep public docs readable even if session init fails temporarily.
      }
      await refreshDocs().catch(() => undefined);
    })();
  }, [refreshDocs]);

  const handleUploadPdf = async (file: File) => {
    setUploadError(null);
    setUploadState("Đang đọc nội dung PDF trên thiết bị...");
    try {
      const parsed = await parsePdf(file);
      if (parsed.scanned) {
        setUploadState(null);
        setUploadError(
          `PDF này có ${parsed.emptyPages}/${parsed.pages} trang không có lớp chữ (PDF quét). Vui lòng dùng PDF có văn bản.`,
        );
        return;
      }
      if (parsed.textChars >= 1000 && !parsed.diacriticsOk) {
        setUploadState(
          `Cảnh báo dấu tiếng Việt (${(parsed.diacriticsRatio * 100).toFixed(1)}%): đang xử lý ${parsed.chunks.length} phần...`,
        );
      } else {
        setUploadState(`Đang chuẩn bị 0/${parsed.chunks.length} phần...`);
      }

      await uploadDocBatches(
        {
          docId: parsed.docId,
          title: file.name.replace(/\.pdf$/i, "") || "Tài liệu PDF",
          pages: parsed.pages,
          chunks: parsed.chunks.map((c) => ({
            ordinal: c.ordinal,
            pageStart: c.pageStart,
            pageEnd: c.pageEnd,
            text: c.text,
          })),
        },
        (done, total) => setUploadState(`Đang lưu chỉ mục tài liệu (${done}/${total})...`),
      );
      setUploadState("Đã sẵn sàng hỏi đáp (tự xoá sau 24 giờ).");
      await refreshDocs();
    } catch (e) {
      setUploadState(null);
      const msg = e instanceof Error ? e.message : "";
      if (!msg || /Tải PDF thất bại|invalid file|cannot parse/i.test(msg)) {
        setUploadError("Không đọc được file PDF này. Vui lòng kiểm tra file có bị hỏng hoặc đặt mật khẩu không.");
      } else {
        setUploadError(msg);
      }
    }
  };

  const handleDeleteDoc = async (docId: string) => {
    setUploadError(null);
    try {
      await deleteDoc(docId);
      const nextDocs = await refreshDocs();
      if (scope === "session" && !nextDocs.some((d) => d.scope === "session")) {
        setScope("all");
      }
      setUploadState("Đã xoá tài liệu.");
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : "Không thể xoá tài liệu");
    }
  };

  const revokeInvoiceUrl = useCallback(() => {
    if (invoiceUrlRef.current && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(invoiceUrlRef.current);
      invoiceUrlRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => revokeInvoiceUrl();
  }, [revokeInvoiceUrl]);

  useEffect(() => {
    if (busy) return;
    saveChatState({ conversationId, scope, turns, activeSources, activeCitationN });
  }, [busy, conversationId, scope, turns, activeSources, activeCitationN]);

  const handleAttachInvoice = async (file: File) => {
    revokeInvoiceUrl();
    const previewUrl = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : undefined;
    if (previewUrl) invoiceUrlRef.current = previewUrl;

    setInvoiceBusy(true);
    setInvoiceError(null);
    setInvoiceAttached(null);
    setInvoicePending({ fileName: file.name, previewUrl });
    setInvoiceStatus("Đang đọc ảnh hoá đơn (có thể mất 15–30 giây ở lần đầu)...");
    try {
      const b64 = await fileToBase64(file);
      let res: Record<string, unknown>;
      try {
        res = await analyzeInvoice(b64, "invoice_v1");
      } catch (firstErr) {
        if (!isRetryableInvoiceError(firstErr)) throw firstErr;
        setInvoiceStatus("Hệ thống đọc ảnh đang khởi động, đang tự động thử lại...");
        if (invoiceRetryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, invoiceRetryDelayMs));
        }
        res = await analyzeInvoice(b64, "invoice_v1");
      }
      const structured = (res.structured as Record<string, unknown>) ?? res;
      setInvoiceAttached({ fileName: file.name, previewUrl, structured });
      setInvoicePending(null);
      setInvoiceStatus(null);
    } catch (e) {
      revokeInvoiceUrl();
      setInvoicePending(null);
      setInvoiceStatus(null);
      setInvoiceError(
        e instanceof Error
          ? `Hoá đơn chưa đọc được (${e.message}). Vui lòng thử lại sau vài giây.`
          : "Không đọc được ảnh hoá đơn. Vui lòng thử lại.",
      );
    } finally {
      setInvoiceBusy(false);
    }
  };

  const handleClearInvoice = useCallback(() => {
    revokeInvoiceUrl();
    setInvoiceAttached(null);
    setInvoicePending(null);
  }, [revokeInvoiceUrl]);

  const handleNewChat = useCallback(() => {
    if (busy) return;
    revokeInvoiceUrl();
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    setTurns([]);
    setConversationId(undefined);
    setActiveSources([]);
    setActiveCitationN(null);
    setSourcesOpen(false);
    setSidebarOpen(false);
    setInvoiceAttached(null);
    setInvoicePending(null);
    setInvoiceStatus(null);
    setInvoiceError(null);
  }, [busy, revokeInvoiceUrl]);

  const handleSend = async (question: string) => {
    const userId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    const attached = invoiceAttached;
    revokeInvoiceUrl();
    setInvoiceAttached(null);
    setInvoicePending(null);
    setBusy(true);
    setTurns((prev) => [
      ...prev,
      { id: userId, role: "user", content: attached ? `${question}\n[Hoá đơn: ${attached.fileName}]` : question },
      { id: assistantId, role: "assistant", content: "", tools: [], sources: [] },
    ]);

    try {
      await streamChat(
        {
          question,
          conversationId,
          scope,
          invoiceContext: attached?.structured ?? null,
        },
        {
          onMeta: (m) => {
            setConversationId(m.conversationId);
            setTurns((prev) => prev.map((t) => (t.id === assistantId ? { ...t, traceId: m.traceId } : t)));
          },
          onToolStart: (ts) => {
            setTurns((prev) =>
              prev.map((t) =>
                t.id === assistantId
                  ? { ...t, tools: [...(t.tools ?? []), { id: ts.id, name: ts.name, status: "running" }] }
                  : t,
              ),
            );
          },
          onToolResult: (tr) => {
            setTurns((prev) =>
              prev.map((t) =>
                t.id === assistantId
                  ? {
                      ...t,
                      tools: (t.tools ?? []).map((x) =>
                        x.id === tr.id ? { ...x, status: "done", summary: tr.summary } : x,
                      ),
                    }
                  : t,
              ),
            );
          },
          onSources: (sources) => {
            setActiveSources(sources);
            setActiveCitationN(sources[0]?.n ?? null);
            if (sources.length > 0 && (typeof window === "undefined" || window.innerWidth > 980)) {
              setSourcesOpen(true);
            }
            setTurns((prev) => prev.map((t) => (t.id === assistantId ? { ...t, sources } : t)));
          },
          onToken: (tok) => {
            setTurns((prev) => prev.map((t) => (t.id === assistantId ? { ...t, content: t.content + tok } : t)));
          },
          onDone: (done) => {
            setTurns((prev) =>
              prev.map((t) =>
                t.id === assistantId
                  ? {
                      ...t,
                      content: done.answer || t.content,
                      abstained: done.abstained,
                      traceId: done.traceId ?? t.traceId,
                    }
                  : t,
              ),
            );
          },
          onError: (code) => {
            setTurns((prev) =>
              prev.map((t) => (t.id === assistantId ? { ...t, content: `Lỗi xử lý (${code}).` } : t)),
            );
          },
        },
      );
    } finally {
      setBusy(false);
    }
  };

  const handleFeedback = async (turnId: string, traceId: string, rating: "up" | "down") => {
    await sendFeedback(traceId, rating);
    setTurns((prev) => prev.map((t) => (t.id === turnId ? { ...t, feedback: rating } : t)));
  };

  const docTitles = Object.fromEntries(docs.map((d) => [d.id, d.title]));
  const hasVisibleSources = sourcesOpen && activeSources.length > 0;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="btn-ghost drawer-toggle"
            aria-label="Mở danh sách tài liệu"
            onClick={() => {
              setSourcesOpen(false);
              setSidebarOpen((v) => !v);
            }}
          >
            <svg className="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <path strokeLinecap="round" d="M3.5 5.5h13M3.5 10h13M3.5 14.5h9" />
            </svg>
            Tài liệu ({docs.length})
          </button>
          <div className="brand">
            <div className="brand-badge" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M7 4h7l4 4v12a1 1 0 01-1 1H7a1 1 0 01-1-1V5a1 1 0 011-1z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M14 4v4h4M9 13h6M9 17h4" />
              </svg>
            </div>
            <div>
              <h1>Trợ lý Tài liệu</h1>
              <span className="subtitle">Hỏi đáp PDF, đọc hoá đơn &amp; tính toán nhanh</span>
            </div>
          </div>
        </div>
        <div className="topbar-actions">
          <button type="button" className="btn-ghost" onClick={handleNewChat} disabled={busy}>
            <svg className="btn-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path strokeLinecap="round" d="M10 4.5v11M4.5 10h11" />
            </svg>
            <span className="label-desktop">Cuộc trò chuyện mới</span>
            <span className="label-mobile">Mới</span>
          </button>
          {showAdmin && (
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setMetricsOpen(true);
                void refreshStats();
              }}
            >
              Giám sát &amp; Số liệu
            </button>
          )}
        </div>
      </header>

      {(sidebarOpen || (typeof window !== "undefined" && window.innerWidth <= 980 && hasVisibleSources)) && (
        <div
          className="drawer-backdrop"
          aria-hidden="true"
          onClick={() => {
            setSidebarOpen(false);
            setSourcesOpen(false);
          }}
        />
      )}

      <main className={hasVisibleSources ? "workspace has-sources" : "workspace"}>
        <DocsSidebar
          docs={docs}
          scope={scope}
          onScopeChange={setScope}
          onUploadPdf={handleUploadPdf}
          onDeleteDoc={handleDeleteDoc}
          uploadState={uploadState}
          uploadError={uploadError}
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
        />

        <ChatPanel
          turns={turns}
          busy={busy}
          invoicePending={invoicePending}
          invoiceAttached={invoiceAttached}
          invoiceBusy={invoiceBusy}
          invoiceStatus={invoiceStatus}
          invoiceError={invoiceError}
          onWarmupInvoice={() => void warmupInvoice()}
          onAttachInvoice={handleAttachInvoice}
          onClearInvoice={handleClearInvoice}
          onSend={handleSend}
          onSelectCitation={(sources, n) => {
            setSidebarOpen(false);
            setActiveSources(sources);
            setActiveCitationN(n);
            setSourcesOpen(true);
          }}
          onFeedback={handleFeedback}
        />

        <SourcesPanel
          sources={activeSources}
          activeIndex={activeCitationN}
          onSelect={setActiveCitationN}
          docTitles={docTitles}
          panelRef={sourcesRef}
          open={hasVisibleSources}
          onClose={() => setSourcesOpen(false)}
        />
      </main>

      <MetricsModal
        open={metricsOpen}
        onClose={() => setMetricsOpen(false)}
        healthOk={healthOk}
        stats={stats}
        onRefresh={refreshStats}
      />
    </div>
  );
}
export default App;
