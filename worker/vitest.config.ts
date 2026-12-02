import { readD1Migrations, defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

const migrations = await readD1Migrations("./migrations");

export default defineWorkersConfig({
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.test.jsonc" },
        miniflare: {
          bindings: {
            STAGING_TOKEN: "test-staging-token",
            LLM_BASE_URL: "http://llm.invalid/v1",
            LLM_API_KEY: "test-llm-key",
            LLM_MODEL: "test-model",
            TEST_MIGRATIONS: migrations,
          },
        },
      },
    },
  },
});
