import { defineConfig } from "@playwright/test";

// Tests of the packaged Mac app. Build it first with `npm run app:build`.
export default defineConfig({
  testDir: "./tests/app",
  // The first launch of a new build waits while macOS checks it.
  timeout: 240_000,
  workers: 1,
  use: { screenshot: "only-on-failure" },
});
