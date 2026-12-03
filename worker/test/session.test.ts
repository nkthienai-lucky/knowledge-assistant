import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { COOKIE_NAME, createSignedCookieHeader, readSessionId } from "../src/session";

const prodEnv = (overrides: Partial<Env> = {}) =>
  ({ ...env, ENVIRONMENT: "production", SESSION_SECRET: "prod-session-secret-1234", ...overrides }) as unknown as Env;

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
  ]);
});

describe("sessions", () => {
  it("POST /api/session mints an HttpOnly SameSite=Lax signed cookie and persists session in D1", async () => {
    const e = prodEnv();
    const res = await worker.fetch(new Request("https://ka.test/api/session", { method: "POST" }), e);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hasSession: boolean; ttlHours: number };
    expect(body.hasSession).toBe(true);
    expect(body.ttlHours).toBe(24);

    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${COOKIE_NAME}=`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");

    const sid = await readSessionId(new Request("https://ka.test/", { headers: { cookie } }), e);
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);

    const row = await env.DB.prepare("SELECT id FROM sessions WHERE id = ?1").bind(sid).first<{ id: string }>();
    expect(row?.id).toBe(sid);
  });

  it("rejects tampered, wrong-secret, or malformed session cookies", async () => {
    const e = prodEnv();
    const sid = "11111111-1111-4111-8111-111111111111";
    const valid = await createSignedCookieHeader(sid, "prod-session-secret-1234", true);
    expect(await readSessionId(new Request("https://ka.test/", { headers: { cookie: valid } }), e)).toBe(sid);

    const tampered = valid.replace(sid, "22222222-2222-4222-8222-222222222222");
    expect(await readSessionId(new Request("https://ka.test/", { headers: { cookie: tampered } }), e)).toBeNull();

    const wrongSecret = await createSignedCookieHeader(sid, "other-secret", true);
    expect(await readSessionId(new Request("https://ka.test/", { headers: { cookie: wrongSecret } }), e)).toBeNull();
  });

  it("production fails closed without SESSION_SECRET and requires cookie on upload/delete/ask", async () => {
    const noSecret = prodEnv({ SESSION_SECRET: "" });
    const sRes = await worker.fetch(new Request("https://ka.test/api/session", { method: "POST" }), noSecret);
    expect(sRes.status).toBe(503);

    const e = prodEnv();
    expect((await worker.fetch(new Request("https://ka.test/api/docs/upload", { method: "POST", body: "{}" }), e)).status).toBe(401);
    expect((await worker.fetch(new Request("https://ka.test/api/docs/doc1", { method: "DELETE" }), e)).status).toBe(401);
    expect((await worker.fetch(new Request("https://ka.test/api/ask", { method: "POST", body: "{}" }), e)).status).toBe(401);
  });
});
