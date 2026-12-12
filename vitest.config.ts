import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.{ts,tsx}"],
    testTimeout: 20000,
    // Tests run sessions in this checkout: automatic reviews would start seats whenever it has edits.
    // Nested sessions' reports are gathered for a moment before they wake their parent: not seconds here.
    env: { SOMNIO_REVIEWS: "off", SOMNIO_REPORT_BATCH_MS: "40", SOMNIO_RANKINGS: "off" },
  },
});
