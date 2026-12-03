import type { ChatMessage } from "./prompt";

export type LlmConfig = { baseUrl: string; apiKey: string; model: string; timeoutMs: number };

export type ToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export type AgentMessage =
  | ChatMessage
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolCompletionResult = {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  streamed?: boolean;
};

export type LlmErrorCode = "timeout" | `http_${number}` | "stream_cut";

/** The message is built from the code only: never the API key, URL or response body. */
export class LlmError extends Error {
  readonly code: LlmErrorCode;
  constructor(code: LlmErrorCode) {
    super(`LLM request failed: ${code}`);
    this.name = "LlmError";
    this.code = code;
  }
}

const MAX_TOKENS = 1024;

/** Incremental SSE parser: feed text, get the `data` payload of each completed event. */
class SseParser {
  private pending = ""; // unprocessed tail: a partial line, plus a held CR that may be half of CRLF
  private data: string[] = [];

  feed(text: string): string[] {
    this.pending += text;
    const hold = this.pending.endsWith("\r") ? "\r" : "";
    const body = this.pending.slice(0, this.pending.length - hold.length).replace(/\r\n?/g, "\n");
    const cut = body.lastIndexOf("\n") + 1;
    this.pending = body.slice(cut) + hold;
    const out: string[] = [];
    for (const line of body.slice(0, cut).split("\n").slice(0, -1)) this.line(line, out);
    return out;
  }

  /** End of stream: process the last partial line and dispatch an unterminated event (lenient). */
  end(): string[] {
    const out: string[] = [];
    const rest = this.pending.replace(/\r\n?/g, "\n");
    this.pending = "";
    for (const line of rest === "" ? [] : rest.split("\n")) this.line(line, out);
    this.line("", out);
    return out;
  }

  private line(line: string, out: string[]): void {
    if (line === "") {
      if (this.data.length > 0) out.push(this.data.join("\n"));
      this.data = [];
      return;
    }
    if (line.startsWith(":")) return; // comment / keepalive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") return; // event / id / retry are not used
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.data.push(value);
  }
}

/**
 * POST {baseUrl}/chat/completions with stream:true and yield each non-empty
 * choices[0].delta.content. Throws LlmError("http_<status>" | "timeout" | "stream_cut");
 * a caller abort (`signal`) rethrows the abort reason instead. Redirects are refused
 * (`redirect: "error"`); a redirect therefore surfaces as a fetch failure -> "stream_cut".
 * `onFinish` is called with every non-null string `choices[0].finish_reason`
 * (e.g. "stop", or "length" when the answer hit max_tokens and is truncated). `timeoutMs` bounds the wait
 * for the first body byte and every later gap between chunks (consumer time is not counted).
 * Uses the global `fetch` (tests stub it with vi.spyOn(globalThis, "fetch")).
 */
export async function* streamChat(
  cfg: LlmConfig,
  messages: readonly AgentMessage[],
  signal?: AbortSignal,
  onFinish?: (reason: string) => void,
): AsyncGenerator<string, void, undefined> {
  signal?.throwIfAborted();

  const ctrl = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disarm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const arm = () => {
    disarm();
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, cfg.timeoutMs);
  };
  const onCallerAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  // Settles (rejects) as soon as ctrl aborts, so a stalled fetch or read cannot outlive the timer.
  const aborted = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  aborted.catch(() => {});

  const fail = (): never => {
    if (timedOut) throw new LlmError("timeout");
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    throw new LlmError("stream_cut");
  };

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    arm(); // covers connect + headers + first body chunk
    let res: Response;
    try {
      res = await Promise.race([
        globalThis.fetch(`${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${cfg.apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream",
          },
          body: JSON.stringify({ model: cfg.model, messages, stream: true, max_tokens: MAX_TOKENS }),
          signal: ctrl.signal,
          redirect: "error",
        }),
        aborted,
      ]);
    } catch {
      return fail(); // never surface the underlying error text
    }
    if (!res.ok) {
      disarm();
      void res.body?.cancel().catch(() => {});
      throw new LlmError(`http_${res.status}`);
    }
    if (!res.body) throw new LlmError("stream_cut");

    reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let first = true;

    for (;;) {
      if (!first) arm(); // first read keeps the timer started before fetch
      first = false;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), aborted]);
      } catch {
        return fail();
      } finally {
        disarm();
      }
      const events = chunk.done ? [...parser.feed(decoder.decode()), ...parser.end()] : parser.feed(decoder.decode(chunk.value, { stream: true }));
      for (const data of events) {
        if (data.trim() === "[DONE]") {
          return;
        }
        let content: unknown;
        let finish: unknown;
        try {
          const frame = JSON.parse(data) as {
            error?: unknown;
            choices?: { delta?: { content?: unknown }; finish_reason?: unknown }[];
          };
          if (frame.error != null) throw new Error("error frame");
          content = frame.choices?.[0]?.delta?.content;
          finish = frame.choices?.[0]?.finish_reason;
        } catch {
          throw new LlmError("stream_cut");
        }
        if (typeof content === "string" && content !== "") yield content;
        if (typeof finish === "string") onFinish?.(finish);
      }
      if (chunk.done) throw new LlmError("stream_cut"); // body ended without [DONE]
    }
  } finally {
    disarm();
    signal?.removeEventListener("abort", onCallerAbort);
    // Close the connection on every exit path (error, early break, or after [DONE]).
    ctrl.abort();
    void reader?.cancel().catch(() => {});
  }
}

type ToolJsonBody = {
  error?: unknown;
  choices?: {
    message?: {
      content?: unknown;
      tool_calls?: { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } }[];
    };
    finish_reason?: unknown;
  }[];
};

type ToolStreamFrame = {
  error?: unknown;
  choices?: {
    delta?: {
      content?: unknown;
      tool_calls?: {
        index?: unknown;
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      }[];
    };
    finish_reason?: unknown;
  }[];
};

function parseToolJsonBody(body: ToolJsonBody | null): ToolCompletionResult {
  if (!body || body.error != null || !Array.isArray(body.choices) || body.choices.length === 0) {
    throw new LlmError("stream_cut");
  }
  const choice = body.choices[0];
  const msg = choice.message;
  const content = typeof msg?.content === "string" ? msg.content : "";
  const toolCalls: ToolCall[] = [];
  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (
        typeof tc?.id === "string" &&
        typeof tc?.function?.name === "string" &&
        typeof tc?.function?.arguments === "string"
      ) {
        toolCalls.push({
          id: tc.id,
          type: "function",
          function: { name: tc.function.name, arguments: tc.function.arguments },
        });
      }
    }
  }
  return {
    content,
    toolCalls,
    finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
    streamed: false,
  };
}

/**
 * OpenAI-compatible chat completion with optional `tools` and incremental token streaming.
 * Uses the same timeout, redirect: "error", and redacted LlmError guarantees as streamChat.
 */
export async function chatWithTools(
  cfg: LlmConfig,
  messages: readonly AgentMessage[],
  tools: readonly ToolDefinition[],
  signal?: AbortSignal,
  onToken?: (t: string) => void,
): Promise<ToolCompletionResult> {
  signal?.throwIfAborted();
  const ctrl = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disarm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const arm = () => {
    disarm();
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, cfg.timeoutMs);
  };
  const onCallerAbort = () => ctrl.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  const aborted = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  aborted.catch(() => {});

  const fail = (): never => {
    if (timedOut) throw new LlmError("timeout");
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    throw new LlmError("stream_cut");
  };

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const wantStream = Boolean(onToken);

  try {
    arm();
    let res: Response;
    try {
      res = await Promise.race([
        globalThis.fetch(`${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${cfg.apiKey}`,
            "content-type": "application/json",
            accept: wantStream ? "text/event-stream, application/json" : "application/json",
          },
          body: JSON.stringify({
            model: cfg.model,
            messages,
            tools: tools.length > 0 ? tools : undefined,
            tool_choice: tools.length > 0 ? "auto" : undefined,
            stream: wantStream,
            max_tokens: MAX_TOKENS,
          }),
          signal: ctrl.signal,
          redirect: "error",
        }),
        aborted,
      ]);
    } catch {
      return fail();
    }

    if (!res.ok) {
      disarm();
      void res.body?.cancel().catch(() => {});
      throw new LlmError(`http_${res.status}`);
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!wantStream || !contentType.includes("text/event-stream")) {
      disarm();
      arm();
      let body: ToolJsonBody | null = null;
      try {
        body = (await Promise.race([res.json().catch(() => null), aborted])) as ToolJsonBody | null;
      } catch {
        return fail();
      } finally {
        disarm();
      }
      return parseToolJsonBody(body);
    }

    if (!res.body) throw new LlmError("stream_cut");
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let content = "";
    let streamed = false;
    let finishReason: string | null = null;
    const tcAccum = new Map<number, { id: string; name: string; arguments: string }>();
    let first = true;

    for (;;) {
      if (!first) arm();
      first = false;
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), aborted]);
      } catch {
        return fail();
      } finally {
        disarm();
      }
      const events = chunk.done
        ? [...parser.feed(decoder.decode()), ...parser.end()]
        : parser.feed(decoder.decode(chunk.value, { stream: true }));

      for (const data of events) {
        if (data.trim() === "[DONE]") {
          const toolCalls: ToolCall[] = [];
          for (const entry of tcAccum.values()) {
            if (entry.id && entry.name) {
              toolCalls.push({
                id: entry.id,
                type: "function",
                function: { name: entry.name, arguments: entry.arguments },
              });
            }
          }
          return { content, toolCalls, finishReason, streamed };
        }
        let frame: ToolStreamFrame;
        try {
          frame = JSON.parse(data) as ToolStreamFrame;
          if (frame.error != null) throw new Error("error frame");
        } catch {
          throw new LlmError("stream_cut");
        }
        const choice = frame.choices?.[0];
        if (!choice) continue;
        if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
        const delta = choice.delta;
        if (delta && typeof delta.content === "string" && delta.content !== "") {
          content += delta.content;
          streamed = true;
          onToken?.(delta.content);
        }
        if (delta && Array.isArray(delta.tool_calls)) {
          delta.tool_calls.forEach((tc, i) => {
            const idx = typeof tc?.index === "number" ? tc.index : i;
            const cur = tcAccum.get(idx) ?? { id: "", name: "", arguments: "" };
            if (typeof tc?.id === "string") cur.id += tc.id;
            if (typeof tc?.function?.name === "string") cur.name += tc.function.name;
            if (typeof tc?.function?.arguments === "string") cur.arguments += tc.function.arguments;
            tcAccum.set(idx, cur);
          });
        }
      }

      if (chunk.done) {
        if (finishReason !== null) {
          const toolCalls: ToolCall[] = [];
          for (const entry of tcAccum.values()) {
            if (entry.id && entry.name) {
              toolCalls.push({
                id: entry.id,
                type: "function",
                function: { name: entry.name, arguments: entry.arguments },
              });
            }
          }
          return { content, toolCalls, finishReason, streamed };
        }
        throw new LlmError("stream_cut");
      }
    }
  } finally {
    disarm();
    signal?.removeEventListener("abort", onCallerAbort);
    ctrl.abort();
    void reader?.cancel().catch(() => {});
  }
}
