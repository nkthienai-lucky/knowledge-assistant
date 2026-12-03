const encoder = new TextEncoder();

export const PING_MS = 15_000;

/** One server-sent event: `event: <name>\ndata: <json>\n\n` (JSON never contains a raw newline). */
export function sseEvent(name: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

export interface SseSink {
  /** Queue an event; a no-op once the stream is closed or the client has gone. */
  send(name: string, data: unknown): void;
  /** Aborted when the client disconnects (the response body is cancelled). */
  readonly signal: AbortSignal;
}

/**
 * Streams the events written by `run` as a `text/event-stream` response. A `ping` event
 * (`{}`) is sent after every `pingMs` without any other event. The ping timer is cleared
 * and the stream closed when `run` settles (success or error) or when the client cancels
 * the body; a cancel also aborts `sink.signal`. `run` must handle its own errors: if it
 * throws anyway, the stream just closes.
 *
 * A ReadableStream (not a TransformStream) is used so a client disconnect reaches us
 * directly through `cancel()` instead of waiting for the next failed write.
 */
export function sseResponse(run: (sink: SseSink) => Promise<void>, pingMs = PING_MS): Response {
  const abort = new AbortController();
  let open = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;

  const stopPing = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const armPing = () => {
    stopPing();
    timer = setTimeout(() => {
      timer = undefined;
      write("ping", {});
    }, pingMs);
  };
  const write = (name: string, data: unknown) => {
    if (!open) return;
    controller.enqueue(sseEvent(name, data));
    armPing();
  };
  const finish = () => {
    stopPing();
    if (!open) return;
    open = false;
    controller.close();
  };

  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      armPing();
      run({ send: write, signal: abort.signal }).then(finish, finish);
    },
    cancel() {
      open = false;
      stopPing();
      abort.abort();
    },
  });

  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  });
}
