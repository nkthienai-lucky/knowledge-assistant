export type DocItem = {
  id: string;
  scope: "public" | "session";
  title: string;
  source: string;
  license: string;
  pages: number;
  createdAt: string;
  expiresAt: string | null;
};

export type SourceCitation = {
  n: number;
  chunkId: string;
  docId: string;
  pageStart: number;
  pageEnd: number;
  excerpt: string;
};

export type ToolEvent = {
  id: string;
  name: string;
  summary?: string;
  status: "running" | "done";
};

export type StatsPayload = {
  requests24h: number;
  p50Ms: number;
  p95Ms: number;
  errorRate: number;
  publicDocs: number;
  uploadedDocs: number;
  feedbackUp: number;
  feedbackDown: number;
};

export async function initSession(): Promise<{ hasSession: boolean; sessionTag: string; ttlHours: number }> {
  const res = await fetch("/api/session", { method: "POST", credentials: "same-origin" });
  if (!res.ok) throw new Error(`Session init failed (${res.status})`);
  return res.json();
}

export async function listDocs(): Promise<DocItem[]> {
  const res = await fetch("/api/docs", { credentials: "same-origin" });
  if (!res.ok) throw new Error(`List docs failed (${res.status})`);
  const data = (await res.json()) as { docs: DocItem[] };
  return data.docs;
}

export async function uploadDocBatches(
  payload: {
    docId: string;
    title: string;
    pages: number;
    chunks: { ordinal: number; pageStart: number; pageEnd: number; text: string }[];
  },
  onProgress?: (uploaded: number, total: number) => void,
): Promise<{ docId: string; expiresAt: string }> {
  const batchSize = 20;
  let lastDocId = payload.docId;
  let expiresAt = "";
  for (let i = 0; i < payload.chunks.length; i += batchSize) {
    const batch = payload.chunks.slice(i, i + batchSize);
    const res = await fetch("/api/docs/upload", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        docId: payload.docId,
        title: payload.title,
        pages: payload.pages,
        chunks: batch,
      }),
    });
    const body = (await res.json()) as { docId?: string; expiresAt?: string; error?: string };
    if (!res.ok) {
      throw new Error(body.error ?? `Upload failed (${res.status})`);
    }
    lastDocId = body.docId ?? lastDocId;
    expiresAt = body.expiresAt ?? expiresAt;
    onProgress?.(Math.min(i + batch.length, payload.chunks.length), payload.chunks.length);
  }
  return { docId: lastDocId, expiresAt };
}

export async function deleteDoc(docId: string): Promise<void> {
  const res = await fetch(`/api/docs/${encodeURIComponent(docId)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  if (!res.ok) throw new Error(`Delete failed (${res.status})`);
}

/** Best-effort ping to wake sleeping GPU containers before an invoice image upload. */
export async function warmupInvoice(): Promise<void> {
  try {
    await fetch("/api/invoice/status", { credentials: "same-origin" });
  } catch {
    // Silent warm-up; errors surface cleanly during actual upload if still offline.
  }
}

export async function analyzeInvoice(base64: string, schemaId: "invoice_v1" | "receipt_v1" = "invoice_v1") {
  const res = await fetch("/api/invoice", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: base64, schemaId, verify: true }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = new Error(String(body.error ?? `Invoice failed (${res.status})`)) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return body;
}

export async function sendFeedback(traceId: string, rating: "up" | "down", note?: string): Promise<void> {
  const res = await fetch("/api/feedback", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ traceId, rating, note }),
  });
  if (!res.ok) throw new Error(`Feedback failed (${res.status})`);
}

export async function fetchHealthAndStats(): Promise<{ ok: boolean; stats: StatsPayload }> {
  const [hRes, sRes] = await Promise.all([fetch("/api/health"), fetch("/api/stats")]);
  const health = (await hRes.json()) as { status?: string };
  const stats = (await sRes.json()) as StatsPayload;
  return { ok: hRes.ok && health.status === "ok", stats };
}

export type ChatStreamHandlers = {
  onMeta?: (data: { conversationId: string; traceId: string }) => void;
  onToolStart?: (data: { id: string; name: string }) => void;
  onToolResult?: (data: { id: string; name: string; summary: string }) => void;
  onSources?: (sources: SourceCitation[]) => void;
  onToken?: (t: string) => void;
  onDone?: (done: { abstained: boolean; cited: number[]; answer: string; traceId?: string; truncated?: boolean }) => void;
  onError?: (code: string) => void;
};

export async function streamChat(
  body: {
    question: string;
    conversationId?: string;
    scope: "all" | "public" | "session";
    invoiceContext?: Record<string, unknown> | null;
  },
  handlers: ChatStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/chat", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    handlers.onError?.(err.error ?? `http_${res.status}`);
    return;
  }
  if (!res.body) {
    handlers.onError?.("stream_cut");
    return;
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";

  const dispatch = (block: string) => {
    let event = "message";
    const lines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
    }
    if (lines.length === 0) return;
    const data = JSON.parse(lines.join("\n"));
    if (event === "meta") handlers.onMeta?.(data);
    else if (event === "tool_start") handlers.onToolStart?.(data);
    else if (event === "tool_result") handlers.onToolResult?.(data);
    else if (event === "sources") handlers.onSources?.(data);
    else if (event === "token") handlers.onToken?.(data.t ?? "");
    else if (event === "done") handlers.onDone?.(data);
    else if (event === "error") handlers.onError?.(data.code ?? "unknown");
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      buf += dec.decode(value, { stream: !done }).replace(/\r\n?/g, "\n");
      let cut = buf.indexOf("\n\n");
      while (cut >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        if (block.trim()) dispatch(block);
        cut = buf.indexOf("\n\n");
      }
    }
    if (done) break;
  }
}
