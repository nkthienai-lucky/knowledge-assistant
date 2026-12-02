import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Drift guard: wrangler.test.jsonc (used by vitest) must keep the same plain
// vars as the top level of wrangler.jsonc.
describe("test env vars", () => {
  it("match the wrangler.jsonc defaults", () => {
    expect(env.ENVIRONMENT).toBe("staging");
    expect(env.RETRIEVAL_MODE).toBe("v2a");
    expect(env.ABSTAIN_MIN_SCORE).toBe("0");
  });
});
