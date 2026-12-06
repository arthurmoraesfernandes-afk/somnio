import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.{ts,tsx}"],
    testTimeout: 20000,
    // Tests run sessions in this checkout: automatic reviews would start seats whenever it has edits.
    env: { SOMNIO_REVIEWS: "off" },
  },
});
