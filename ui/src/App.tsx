import { useCallback, useEffect, useState } from "react";
import {
  analyzeInvoice,
  deleteDoc,
  fetchHealthAndStats,
  initSession,
  listDocs,
  sendFeedback,
  streamChat,
  uploadDocBatches,
  type DocItem,
  type SourceCitation,
  type StatsPayload,
} from "./api";
import { ChatPanel, type ChatTurn } from "./components/ChatPanel";
import { DocsSidebar } from "./components/DocsSidebar";
import { MetricsModal } from "./components/MetricsModal";
import { PrivacyBanner } from "./components/PrivacyBanner";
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

type AppProps = {
  parsePdf?: typeof parsePdfInBrowser;
};

export function App({ parsePdf = parsePdfInBrowser }: AppProps) {
  const [docs, setDocs] = useState<DocItem[]>([]);
  const [scope, setScope] = useState<"all" | "public" | "session">("all");
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [conversationId, setConversationId] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const [uploadState, setUploadState] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [invoiceBusy, setInvoiceBusy] = useState(false);
  const [invoiceAttached, setInvoiceAttached] = useState<{
    fileName: string;
    structured: Record<string, unknown>;
  } | null>(null);

  const [activeSources, setActiveSources] = useState<SourceCitation[]>([]);
  const [activeCitationN, setActiveCitationN] = useState<number | null>(null);

  const [metricsOpen, setMetricsOpen] = useState(false);
  const [healthOk, setHealthOk] = useState<boolean | null>(null);
  const [stats, setStats] = useState<StatsPayload | null>(null);

  const refreshDocs = useCallback(async () => {
    const d = await listDocs();
    setDocs(d);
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
    setUploadState("Đang tách chữ PDF bằng ka-wasm...");
    try {
      const parsed = await parsePdf(file);
      if (parsed.scanned) {
        setUploadState(null);
        setUploadError(
          `PDF này có ${parsed.emptyPages}/${parsed.pages} trang không có lớp chữ (PDF quét). Vui lòng dùng OCR hoặc PDF có text.`,
        );
        return;
      }
      if (parsed.textChars >= 1000 && !parsed.diacriticsOk) {
        setUploadState(
          `Cảnh báo dấu tiếng Việt (${(parsed.diacriticsRatio * 100).toFixed(1)}%): đang tải ${parsed.chunks.length} đoạn...`,
        );
      } else {
        setUploadState(`Đang tải 0/${parsed.chunks.length} đoạn...`);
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
        (done, total) => setUploadState(`Đang nạp vector ${done}/${total}...`),
      );
      setUploadState(`Đã tải xong (${parsed.chunks.length} đoạn, lưu 24h).`);
      await refreshDocs();
    } catch (e) {
      setUploadState(null);
      setUploadError(e instanceof Error ? e.message : "Tải PDF thất bại");
    }
  };

  const handleDeleteDoc = async (docId: string) => {
    setUploadError(null);
    try {
      await deleteDoc(docId);
      await refreshDocs();
      setUploadState("Đã xoá tài liệu.");
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : "Không thể xoá tài liệu");
    }
  };

  const handleAttachInvoice = async (file: File) => {
    setInvoiceBusy(true);
    setUploadError(null);
    try {
      const b64 = await fileToBase64(file);
      const res = await analyzeInvoice(b64, "invoice_v1");
      const structured = (res.structured as Record<string, unknown>) ?? res;
      setInvoiceAttached({ fileName: file.name, structured });
    } catch (e) {
      setUploadError(e instanceof Error ? `Hoá đơn: ${e.message}` : "Không đọc được ảnh hoá đơn");
    } finally {
      setInvoiceBusy(false);
    }
  };

  const handleSend = async (question: string) => {
    const userId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    const attached = invoiceAttached;
    setInvoiceAttached(null);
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

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <h1>Knowledge Assistant</h1>
          <span className="subtitle">RAG có trích dẫn · Agent 3 tool · Cloudflare Workers Free</span>
        </div>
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
      </header>

      <PrivacyBanner />

      <main className="workspace">
        <DocsSidebar
          docs={docs}
          scope={scope}
          onScopeChange={setScope}
          onUploadPdf={handleUploadPdf}
          onDeleteDoc={handleDeleteDoc}
          uploadState={uploadState}
          uploadError={uploadError}
        />

        <ChatPanel
          turns={turns}
          busy={busy}
          invoiceAttached={invoiceAttached}
          invoiceBusy={invoiceBusy}
          onAttachInvoice={handleAttachInvoice}
          onClearInvoice={() => setInvoiceAttached(null)}
          onSend={handleSend}
          onSelectCitation={(sources, n) => {
            setActiveSources(sources);
            setActiveCitationN(n);
          }}
          onFeedback={handleFeedback}
        />

        <SourcesPanel sources={activeSources} activeIndex={activeCitationN} onSelect={setActiveCitationN} />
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
