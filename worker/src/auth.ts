import type { Env } from "./env";
import { json } from "./http";

const BEARER = "Bearer ";
const encoder = new TextEncoder();

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

// Compare SHA-256 digests (always 32 bytes) with a XOR loop that never exits
// early, so neither the token's content nor its length leaks through timing.
async function tokenMatches(supplied: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(supplied), sha256(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) {
    difference |= a[i] ^ b[i];
  }
  return difference === 0;
}

const unauthorized = () => json({ error: "unauthorized" }, 401);

/** Returns a 401 Response when the bearer token is missing or wrong, else null. */
export async function requireStagingToken(req: Request, env: Env): Promise<Response | null> {
  const expected = env.STAGING_TOKEN;
  if (!expected || expected.trim() === "") return unauthorized(); // fail closed when the secret is unset or blank
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith(BEARER)) return unauthorized();
  return (await tokenMatches(header.slice(BEARER.length), expected)) ? null : unauthorized();
}
