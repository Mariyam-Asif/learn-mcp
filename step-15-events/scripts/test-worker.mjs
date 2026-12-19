import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const stepDirectory = dirname(fileURLToPath(import.meta.url));
const testTempDirectory = resolve(stepDirectory, "../.t");

mkdirSync(testTempDirectory, { recursive: true });

const vitestCli = resolve(stepDirectory, "../node_modules/vitest/vitest.mjs");
const baseArgs = ["run", "--config", "vitest.config.ts"];
const forwardedArgs = process.argv.slice(2);
const env = {
  ...process.env,
  TEMP: testTempDirectory,
  TMP: testTempDirectory,
  TMPDIR: testTempDirectory,
};

function runVitest(args) {
  const result = spawnSync(process.execPath, [vitestCli, ...args], {
    env,
    stdio: "inherit",
  });

  if (result.error) throw result.error;
  return result.status ?? 1;
}

// Miniflare's Workflow Durable Object can outlive the pool's per-file teardown
// when it shares a Vitest invocation with other files on Windows. Run each
// Workflow test file in its own fresh Worker pool; every test still executes.
const hasExplicitFileFilter = forwardedArgs.some((argument) => !argument.startsWith("-"));
if (hasExplicitFileFilter) {
  process.exitCode = runVitest([...baseArgs, ...forwardedArgs]);
} else {
  const workflowTests = [
    "test/sales-report-workflow.retry.test.ts",
    "test/sales-report-workflow.authority.test.ts",
  ];
  const mainSuiteStatus = runVitest([
    ...baseArgs,
    ...forwardedArgs,
    "--exclude",
    "test/sales-report-workflow.*.test.ts",
  ]);

  process.exitCode = mainSuiteStatus;
  for (const workflowTest of workflowTests) {
    if (process.exitCode !== 0) break;
    process.exitCode = runVitest([...baseArgs, workflowTest, ...forwardedArgs]);
  }
}
