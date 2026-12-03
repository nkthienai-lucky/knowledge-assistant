import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { verifyTurnstile } from "../src/turnstile";

afterEach(() => vi.restoreAllMocks());

describe("verifyTurnstile", () => {
  it("skips when TURNSTILE_SECRET_KEY is unset", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const res = await verifyTurnstile(new Request("https://ka.test"), undefined, env as unknown as Env);
    expect(res).toEqual({ ok: true, skipped: true });
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects missing token and verifies valid token via siteverify", async () => {
    const e = { ...env, TURNSTILE_SECRET_KEY: "ts-secret" } as unknown as Env;
    const req = new Request("https://ka.test", { headers: { "cf-connecting-ip": "1.2.3.4" } });

    expect(await verifyTurnstile(req, "", e)).toEqual({ ok: false, code: "turnstile_required" });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }));
    expect(await verifyTurnstile(req, "valid-token", e)).toEqual({ ok: true });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ success: false }), { status: 200 }));
    expect(await verifyTurnstile(req, "bad-token", e)).toEqual({ ok: false, code: "turnstile_failed" });
  });
});
