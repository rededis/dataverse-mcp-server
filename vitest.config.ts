import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// A worktree in .claude/worktrees/ without dependencies of its own would
// take them from the checkout that holds it: some tests would run on that
// checkout's versions and others fail on a missing loader. Stop all of them
// instead. .husky/post-checkout installs them in a new worktree.
if (!existsSync(resolve(__dirname, "node_modules"))) {
  throw new Error(
    "This checkout has no node_modules of its own: run `npm ci` in it first.",
  );
}

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**"],
      // The entry points run only as child processes in the tests, which
      // v8 coverage in the test process does not see.
      exclude: ["src/index.ts", "src/server/index.ts"],
      reporter: [["text", { skipFull: true }], "text-summary"],
      // Each floor is the measured value rounded down, minus two, so noise
      // does not fail a build. Raise them when coverage rises; never lower.
      thresholds: {
        lines: 95,
        branches: 89,
        functions: 96,
        statements: 95,
      },
    },
  },
});
