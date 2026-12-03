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

// fetch(..., { redirect: "error" }) is rejected by the deployed Workers runtime unless
// the fetch_redirect_error flag is on. Stubbed-fetch tests cannot see that, so check
// the deploy config. wrangler.test.jsonc cannot carry the flag: the bundled workerd
// (1.20260310.1) does not know it and refuses to start.
function parseJsonc(raw: string): {
  compatibility_flags?: string[];
  env?: Record<string, { compatibility_flags?: string[]; vars?: Record<string, string> }>;
} {
  const noComments = raw
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
  return JSON.parse(noComments);
}

describe("fetch_redirect_error flag", () => {
  it("is set in wrangler.jsonc and not dropped by env.staging or env.production", async () => {
    const deploy = parseJsonc((await import("../wrangler.jsonc?raw")).default);
    expect(deploy.compatibility_flags).toContain("fetch_redirect_error");
    // An env that declares its own flags would replace the inherited list.
    for (const envName of ["staging", "production"]) {
      const flags = deploy.env?.[envName]?.compatibility_flags;
      if (flags !== undefined) expect(flags).toContain("fetch_redirect_error");
    }
    expect(deploy.env?.production?.vars?.ALLOWED_CORPORA).toBeUndefined();
    expect(deploy.env?.production?.vars?.RERANK).toBe("off");
  });

  it("is used by the code that needs it", async () => {
    const llm = (await import("../src/llm.ts?raw")).default;
    const diag = (await import("../src/diag.ts?raw")).default;
    expect(llm).toContain('redirect: "error"');
    expect(diag).toContain('redirect: "error"');
  });
});
