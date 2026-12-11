import { defineConfig } from "vitest/config";

/** Against a fork of Robinhood Chain: needs anvil, `pnpm build:chain`, and network access. */
const fork = Boolean(process.env.FORK);

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["**/node_modules/**", ...(fork ? [] : ["**/*.fork.test.ts"])],
    testTimeout: fork ? 120_000 : 5_000,
    hookTimeout: fork ? 120_000 : 10_000,
  },
});
