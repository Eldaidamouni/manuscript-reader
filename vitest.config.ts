import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts"],
    // Password hashing and real PDFs take longer while the computer is busy. The limit only stops a test that hangs.
    testTimeout: 30_000,
  },
});
