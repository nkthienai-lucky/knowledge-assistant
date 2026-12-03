import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

function sseStream(events: { event: string; data: unknown }[]) {
  const enc = new TextEncoder();
  const payload = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(payload));
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("Knowledge Assistant UI", () => {
  it("renders privacy notice, public CC BY 4.0 docs, streams chat with citations, and submits feedback", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/session") {
        return new Response(JSON.stringify({ hasSession: true, sessionTag: "abcd", ttlHours: 24 }), { status: 200 });
      }
      if (url === "/api/docs" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            docs: [
              {
                id: "pub1",
                scope: "public",
                title: "Phong trào Bình dân học vụ số",
                source: "https://zenodo.org/records/14515376",
                license: "CC-BY-4.0",
                pages: 20,
                createdAt: "2026-12-03",
                expiresAt: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/chat") {
        return sseStream([
          { event: "meta", data: { conversationId: "c1", traceId: "11111111-1111-4111-8111-111111111111" } },
          { event: "tool_start", data: { id: "tc1", name: "search_documents" } },
          { event: "tool_result", data: { id: "tc1", name: "search_documents", summary: "1 đoạn" } },
          {
            event: "sources",
            data: [
              {
                n: 1,
                chunkId: "pub1:00000",
                docId: "pub1",
                pageStart: 4,
                pageEnd: 5,
                excerpt: "Đoạn trích ---- mẫu \uF0A8 sạch",
              },
            ],
          },
          { event: "token", data: { t: "**Nội dung** mẫu [1].\n\n- Mục một\n- Mục hai" } },
          {
            event: "done",
            data: { abstained: false, cited: [1], answer: "**Nội dung** mẫu [1].\n\n- Mục một\n- Mục hai", traceId: "11111111-1111-4111-8111-111111111111" },
          },
        ]);
      }
      if (url === "/api/feedback") {
        return new Response(JSON.stringify({ recorded: true, id: "fb1" }), { status: 201 });
      }
      return new Response("{}", { status: 200 });
    });

    const { container, unmount } = render(<App />);
    const fullText = container.textContent ?? "";
    expect(fullText).toContain("Trợ lý Tài liệu");
    expect(fullText).not.toMatch(/ka-wasm|Cloudflare Workers|Free tier|search_documents|Agent 3 tool/i);
    expect(screen.queryByText("Giám sát & Số liệu")).toBeNull();
    expect(screen.getByRole("note", { name: "Thông báo quyền riêng tư" }).textContent).toContain("trực tiếp trên thiết bị");

    await waitFor(() => {
      expect(screen.getByText("Phong trào Bình dân học vụ số")).toBeTruthy();
    });

    const input = screen.getByPlaceholderText("Nhập câu hỏi của bạn...");
    fireEvent.change(input, { target: { value: "Mục tiêu là gì?" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(screen.getByText("Đoạn trích mẫu sạch")).toBeTruthy();
      expect(screen.getByText(/Đã tra cứu tài liệu \(1 đoạn\)/)).toBeTruthy();
      expect(screen.getByText("Sao chép")).toBeTruthy();
      const bold = screen.getByText("Nội dung");
      expect(bold.tagName).toBe("STRONG");
      const li = screen.getByText("Mục một");
      expect(li.tagName).toBe("LI");
      expect(screen.getAllByText("Phong trào Bình dân học vụ số").length).toBeGreaterThanOrEqual(2);
    });

    fireEvent.click(screen.getByLabelText("Đóng nguồn trích dẫn"));
    expect(screen.queryByText("Nguồn trích dẫn (1)")).toBeNull();
    fireEvent.click(screen.getByText("[1]"));
    expect(screen.getByText("Nguồn trích dẫn (1)")).toBeTruthy();

    fireEvent.click(screen.getByText("Không đúng"));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/feedback",
        expect.objectContaining({ method: "POST" }),
      );
    });

    // Simulate page reload (F5) via unmount + fresh mount
    unmount();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("Mục tiêu là gì?")).toBeTruthy();
      expect(screen.getByText("Mục một")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Cuộc trò chuyện mới"));
    await waitFor(() => {
      expect(screen.getByText("Tôi có thể giúp gì cho bạn?")).toBeTruthy();
    });
  });

  it("auto-retries invoice upload once after 502 cold-start failure", async () => {
    let invoiceAttempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/session") {
        return new Response(JSON.stringify({ hasSession: true, sessionTag: "abcd", ttlHours: 24 }), { status: 200 });
      }
      if (url === "/api/docs") {
        return new Response(JSON.stringify({ docs: [] }), { status: 200 });
      }
      if (url === "/api/invoice") {
        invoiceAttempts += 1;
        if (invoiceAttempts === 1) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response(
          JSON.stringify({ structured: { supplier_name: "Cửa hàng ABC", total_amount: 120000 } }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });

    const { container } = render(<App invoiceRetryDelayMs={0} />);
    const fileInput = container.querySelector('input[type="file"][accept*="image/png"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    const imgFile = new File(["fake-png"], "bill.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [imgFile] } });

    await waitFor(() => {
      expect(invoiceAttempts).toBe(2);
      expect(screen.getByText(/Hoá đơn đã trích: bill\.png/)).toBeTruthy();
      expect(screen.getByText(/Cửa hàng ABC · 120\.000 VNĐ/)).toBeTruthy();
    });
  });
});
