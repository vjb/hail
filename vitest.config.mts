import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

/** These use a real Postgres. `npm test` runs them; `npm run test:unit` leaves them out. */
const NEEDS_POSTGRES = [
  "src/db/demo-history.test.ts",
  "src/domain/bounty/service.test.ts",
  "src/domain/ledger/ledger.test.ts",
  "src/domain/payouts/payouts.test.ts",
  "src/domain/timers/timers.test.ts",
  "src/domain/verify/verify.test.ts",
  "src/domain/webhooks/process.test.ts",
  "src/domain/work/work.test.ts",
  "src/lib/api.test.ts",
];

export default defineConfig(({ mode }) => {
  const unit = mode === "unit";
  return {
    resolve: {
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    },
    test: {
      include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
      exclude: [...configDefaults.exclude, ...(unit ? NEEDS_POSTGRES : [])],
      environment: "node",
      globalSetup: unit ? [] : ["tests/global-setup.ts"],
      setupFiles: ["tests/setup-env.ts"],
      testTimeout: 20_000,
    },
  };
});
