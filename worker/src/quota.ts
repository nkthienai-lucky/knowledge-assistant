import type { Env } from "./env";

export type QuotaResult = "ok" | "rate_limited" | "ip_daily_limit" | "daily_limit";

// Defaults keep a public demo inside the Free tier (Vectorize allows about 960 questions a day).
const DEFAULT_PER_MINUTE = 6;
const DEFAULT_PER_IP_DAY = 50;
const DEFAULT_PER_DAY = 800;
const CLEANUP_CHANCE = 0.02;
const KEEP_DAYS = 2;

function limit(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return typeof raw === "string" && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/**
 * The address a quota is counted against. One IPv6 client usually holds a whole /64 and can
 * rotate inside it, so IPv6 is counted per /64; IPv4 (also in mapped form) stays whole.
 */
export function rateKeyAddress(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => (Number.parseInt(g, 16) || 0).toString(16)).join(":")}::/64`;
}

/** SHA-256 of day, secret and IP: counters never hold an address, and it changes daily. */
async function ipTag(day: string, secret: string, ip: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${day}|${secret}|${ip}`));
  return [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Counts one question against the per-IP minute, per-IP day and global day limits in a single
 * D1 batch (one subrequest, one transaction). A call rejected by an earlier limit does not
 * consume the later ones, so one noisy client cannot spend the shared daily budget.
 * D1 counters are used because the Rate Limiting binding did not stop a measured burst
 * (see vision-assistant). Throws when D1 fails: callers must fail closed.
 */
export async function checkQuota(env: Env, req: Request, now = new Date()): Promise<QuotaResult> {
  const perMinute = limit(env.ASK_PER_MINUTE, DEFAULT_PER_MINUTE);
  const perIpDay = limit(env.ASK_PER_IP_DAY, DEFAULT_PER_IP_DAY);
  const perDay = limit(env.ASK_PER_DAY, DEFAULT_PER_DAY);
  const iso = now.toISOString();
  const day = iso.slice(0, 10);
  const salt = env.SESSION_SECRET || env.STAGING_TOKEN || "";
  const tag = await ipTag(day, salt, rateKeyAddress(req.headers.get("cf-connecting-ip") ?? "unknown"));
  const minuteKey = `m|${iso.slice(0, 16)}|${tag}`;
  const ipDayKey = `d|${day}|${tag}`;
  const globalKey = `g|${day}`;

  const [minute, ipDay, global] = await env.DB.batch<{ count: number }>([
    env.DB.prepare(
      "INSERT INTO usage(key, count, day) VALUES (?1, 1, ?2) " +
        "ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count",
    ).bind(minuteKey, day),
    env.DB.prepare(
      "INSERT INTO usage(key, count, day) SELECT ?1, 1, ?2 " +
        "WHERE (SELECT count FROM usage WHERE key = ?3) <= ?4 " +
        "ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count",
    ).bind(ipDayKey, day, minuteKey, perMinute),
    env.DB.prepare(
      "INSERT INTO usage(key, count, day) SELECT ?1, 1, ?2 " +
        "WHERE (SELECT count FROM usage WHERE key = ?3) <= ?4 " +
        "AND (SELECT count FROM usage WHERE key = ?5) <= ?6 " +
        "ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE count < ?7 RETURNING count",
    ).bind(globalKey, day, minuteKey, perMinute, ipDayKey, perIpDay, perDay),
  ]);

  if (Math.random() < CLEANUP_CHANCE) {
    const cutoff = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    await env.DB.prepare("DELETE FROM usage WHERE day < ?1").bind(cutoff).run().catch(() => undefined);
  }

  if ((minute.results[0]?.count ?? Number.POSITIVE_INFINITY) > perMinute) return "rate_limited";
  if ((ipDay.results[0]?.count ?? Number.POSITIVE_INFINITY) > perIpDay) return "ip_daily_limit";
  return global.results.length === 0 ? "daily_limit" : "ok";
}
