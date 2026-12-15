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
// when it shares a Vitest invocation with the rest of this suite on Windows.
// Run every other file first, then the Workflow file in a fresh Worker pool;
// both runs retain per-file storage isolation and every test still executes.
const hasExplicitFileFilter = forwardedArgs.some((argument) => !argument.startsWith("-"));
if (hasExplicitFileFilter) {
  process.exitCode = runVitest([...baseArgs, ...forwardedArgs]);
} else {
  const retryTest = "test/sales-report-workflow.retry.test.ts";
  const mainSuiteStatus = runVitest([
    ...baseArgs,
    ...forwardedArgs,
    "--exclude",
    retryTest,
  ]);

  process.exitCode = mainSuiteStatus === 0
    ? runVitest([...baseArgs, retryTest, ...forwardedArgs])
    : mainSuiteStatus;
}
