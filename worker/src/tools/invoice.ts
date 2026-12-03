import type { Env } from "../env";
import { json } from "../http";

const MAX_INVOICE_BODY_BYTES = 11_500_000; // ~8 MB binary base64 + JSON wrapper
const INTERNAL_TIMEOUT_MS = 180_000;
const STATUS_TIMEOUT_MS = 8_000;

/** Ping the bound Vision worker to wake Modal GPU containers before an upload. */
export async function handleInvoiceStatus(env: Env): Promise<Response> {
  if (!env.VISION) {
    return json({ ready: false, configured: false }, 200);
  }
  try {
    const upstream = await env.VISION.fetch(
      new Request("https://vision-internal/v1/demo/status", {
        method: "GET",
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      }),
    );
    if (upstream.ok) {
      const out = await upstream.json().catch(() => ({}));
      return json({ ready: true, warming: false, upstream: out }, 200);
    }
    return json({ ready: false, warming: true }, 200);
  } catch {
    return json({ ready: false, warming: true }, 200);
  }
}

export async function handleInvoiceAnalyze(req: Request, env: Env): Promise<Response> {
  if (!env.VISION || !env.VISION_INTERNAL_TOKEN?.trim()) {
    return json({ error: "vision_not_configured" }, 503);
  }
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_INVOICE_BODY_BYTES) {
    return json({ error: "file_too_large" }, 413);
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (rawText.length > MAX_INVOICE_BODY_BYTES) {
    return json({ error: "file_too_large" }, 413);
  }

  let body: unknown;
  try {
    body = JSON.parse(rawText);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return json({ error: "invalid_request" }, 400);
  }
  const obj = body as { data?: unknown; schemaId?: unknown; verify?: unknown };
  if (typeof obj.data !== "string" || obj.data.trim() === "") {
    return json({ error: "invalid_request" }, 400);
  }
  const schemaId = obj.schemaId === "receipt_v1" ? "receipt_v1" : "invoice_v1";

  try {
    const upstream = await env.VISION.fetch(
      new Request("https://vision-internal/v1/internal/analyze", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-token": env.VISION_INTERNAL_TOKEN.trim(),
        },
        body: JSON.stringify({
          file: { data: obj.data.trim() },
          schema_id: schemaId,
          verify: obj.verify === true,
        }),
        signal: AbortSignal.timeout(INTERNAL_TIMEOUT_MS),
      }),
    );
    const out = await upstream.json().catch(() => ({ error: "invalid_gateway_response" }));
    return json(out, upstream.status);
  } catch {
    return json({ error: "vision_unreachable" }, 502);
  }
}
