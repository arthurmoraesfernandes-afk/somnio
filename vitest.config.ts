import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.{ts,tsx}"],
    testTimeout: 20000,
    // No test reaches a real agent CLI: built-in commands are hidden from PATH and starting one fails the test.
    setupFiles: ["packages/server/test/isolation.ts"],
    // Tests run sessions in this checkout: automatic reviews would start seats whenever it has edits.
    // Nested sessions' reports are gathered for a moment before they wake their parent: not seconds here.
    env: { SOMNIO_REVIEWS: "off", SOMNIO_REPORT_BATCH_MS: "40", SOMNIO_RANKINGS: "off", SOMNIO_MODEL_CATALOGS: "off" },
  },
});
