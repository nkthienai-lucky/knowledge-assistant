import type { Env } from "./env";
import { json } from "./http";
import { verifyTurnstile } from "./turnstile";

export const COOKIE_NAME = "ka_sid";
const SESSION_TTL_SECONDS = 86_400;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIG_RE = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export function sessionSecret(env: Env): string | null {
  const explicit = env.SESSION_SECRET?.trim();
  if (explicit) return explicit;
  if (env.ENVIRONMENT === "staging") {
    const staging = env.STAGING_TOKEN?.trim();
    if (staging) return staging;
  }
  return null;
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return toHex(sig);
}

function parseCookie(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

export async function createSignedCookieHeader(sessionId: string, secret: string, secure: boolean): Promise<string> {
  const sig = await hmacHex(secret, sessionId);
  const attrs = ["HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${SESSION_TTL_SECONDS}`];
  if (secure) attrs.push("Secure");
  return `${COOKIE_NAME}=${sessionId}.${sig}; ${attrs.join("; ")}`;
}

export async function readSessionId(req: Request, env: Env): Promise<string | null> {
  const secret = sessionSecret(env);
  if (!secret) return null;
  const val = parseCookie(req, COOKIE_NAME);
  if (!val) return null;
  const dot = val.indexOf(".");
  if (dot < 0) return null;
  const id = val.slice(0, dot);
  const sig = val.slice(dot + 1);
  if (!SESSION_ID_RE.test(id) || !SIG_RE.test(sig)) return null;
  const expected = await hmacHex(secret, id);
  return constantTimeHexEqual(sig, expected) ? id : null;
}

export async function sessionHash(sessionId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(sessionId));
  return toHex(digest).slice(0, 16);
}

export async function handleCreateSession(req: Request, env: Env): Promise<Response> {
  const secret = sessionSecret(env);
  if (!secret) return json({ error: "session_not_configured" }, 503);

  const existing = await readSessionId(req, env);
  if (!existing && env.TURNSTILE_SECRET_KEY?.trim()) {
    const body = (await req.json().catch(() => ({}))) as { turnstileToken?: unknown };
    const token = typeof body?.turnstileToken === "string" ? body.turnstileToken : undefined;
    const check = await verifyTurnstile(req, token, env);
    if (!check.ok) return json({ error: check.code }, 403);
  }
  const sid = existing ?? crypto.randomUUID();
  const now = new Date().toISOString();

  await env.DB.prepare(
    "INSERT INTO sessions(id, created_at, last_seen_at) VALUES (?1, ?2, ?2) " +
      "ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at",
  )
    .bind(sid, now)
    .run();

  const url = new URL(req.url);
  const secure = url.protocol === "https:";
  const res = json({
    hasSession: true,
    sessionTag: (await sessionHash(sid)).slice(0, 8),
    turnstileSiteKey: env.TURNSTILE_SITE_KEY ?? null,
    ttlHours: 24,
  });
  res.headers.set("set-cookie", await createSignedCookieHeader(sid, secret, secure));
  return res;
}

export async function requireSession(req: Request, env: Env): Promise<{ sessionId: string } | Response> {
  const sid = await readSessionId(req, env);
  if (!sid) return json({ error: "session_required" }, 401);
  return { sessionId: sid };
}
