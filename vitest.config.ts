import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The TypeScript build emits compiled copies of tests under dist/tests.
    // Never execute those alongside the source tests.
    exclude: [
      "**/node_modules/**",
      "**/.git/**",
      "dist/**",
      "**/coverage/**"
    ]
  }
});
