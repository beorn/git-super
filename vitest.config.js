import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["tests/**/*.{test,spec}.{ts,tsx}"],
    setupFiles: ["tests/setup.ts"],
    // Shared fleet host cap: an uncapped standalone run spawns 31 forks (#44009); CLI --maxWorkers still wins.
    maxWorkers: 2,
  },
})
