import type { Env } from "./env";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 5000;

/**
 * Verifies a Cloudflare Turnstile token when TURNSTILE_SECRET_KEY is configured.
 * When the secret is unset (local dev, staging, or public demo before Turnstile
 * keys are added), returns `{ ok: true, skipped: true }`.
 */
export async function verifyTurnstile(
  req: Request,
  token: string | undefined | null,
  env: Env,
): Promise<{ ok: true; skipped?: boolean } | { ok: false; code: string }> {
  const secret = env.TURNSTILE_SECRET_KEY?.trim() ?? "";
  if (secret === "") return { ok: true, skipped: true };

  const clean = typeof token === "string" ? token.trim() : "";
  if (clean === "" || clean.length > 4096) {
    return { ok: false, code: "turnstile_required" };
  }

  const form = new URLSearchParams();
  form.set("secret", secret);
  form.set("response", clean);
  const ip = req.headers.get("cf-connecting-ip");
  if (ip) form.set("remoteip", ip);

  try {
    const res = await globalThis.fetch(VERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return { ok: false, code: "turnstile_unavailable" };
    const body = (await res.json()) as { success?: unknown };
    return body.success === true ? { ok: true } : { ok: false, code: "turnstile_failed" };
  } catch {
    return { ok: false, code: "turnstile_unavailable" };
  }
}
