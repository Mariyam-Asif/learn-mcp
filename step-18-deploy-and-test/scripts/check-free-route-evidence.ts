import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Free-route eval gate for CI when no Anthropic API credits are available.
 *
 * Step 18's primary gate runs `npm run evals -- --min-pass-rate 0.9` against
 * staging with ANTHROPIC_API_KEY. The bootcamp's free route lets a learner
 * with no API credits replace that run with a manual pass of all 30 prompts in
 * claude.ai and ChatGPT (and Claude Desktop where available), recorded in
 * `evals/manual-pass.md` and committed with the release. This script makes the
 * free route a real gate rather than an unchecked promise:
 *
 * - all 30 prompt rows must record first-pass and final results for claude.ai
 *   and ChatGPT (P or F), and a mark (P, F or —) for Claude Desktop;
 * - claude.ai and ChatGPT each need at least 27 of 30 final passes (the same
 *   90% threshold as the automated gate);
 * - any failure row must have a note;
 * - the summary metadata line must be filled in;
 * - NOTES.md must record the free-route reason (no Anthropic API credits).
 *
 * It never calls the network and never reads a secret.
 */

const REQUIRED_ROWS = 30;
const DEFAULT_MIN_PASS_RATE = 0.9;

type RowResult = {
  id: string;
  claudeFirst: string;
  claudeFinal: string;
  desktopFirst: string;
  desktopFinal: string;
  chatGptFirst: string;
  chatGptFinal: string;
  notes: string;
};

export type FreeRouteEvaluation = {
  ok: boolean;
  rowCount: number;
  claudePasses: number;
  chatGptPasses: number;
  desktopPasses: number;
  desktopChecked: number;
  problems: string[];
};

function normalizeMark(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "-" || trimmed === "—" || trimmed === "–") return "—";
  return trimmed.toUpperCase();
}

function isResultMark(value: string, allowNotChecked: boolean): boolean {
  if (value === "P" || value === "F") return true;
  return allowNotChecked && value === "—";
}

/**
 * Parse the 30 data rows from `evals/manual-pass.md`. Cells are pipe-delimited
 * and prompts use `<br>` instead of newlines; no prompt contains a pipe.
 */
export function parseManualPassRows(markdown: string): RowResult[] {
  const rows: RowResult[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length !== 12) continue;
    const [id, persona, , , , claudeFirst, claudeFinal, desktopFirst, desktopFinal, chatGptFirst, chatGptFinal, notes] = cells;
    if (persona !== "sales_manager" && persona !== "staff") continue;
    if (!id) continue;
    rows.push({
      id,
      claudeFirst: normalizeMark(claudeFirst ?? ""),
      claudeFinal: normalizeMark(claudeFinal ?? ""),
      desktopFirst: normalizeMark(desktopFirst ?? ""),
      desktopFinal: normalizeMark(desktopFinal ?? ""),
      chatGptFirst: normalizeMark(chatGptFirst ?? ""),
      chatGptFinal: normalizeMark(chatGptFinal ?? ""),
      notes: notes ?? "",
    });
  }
  return rows;
}

export function evaluateFreeRouteEvidence(
  manualPassMarkdown: string,
  notesMarkdown: string,
  minPassRate = DEFAULT_MIN_PASS_RATE,
): FreeRouteEvaluation {
  const problems: string[] = [];
  const rows = parseManualPassRows(manualPassMarkdown);

  if (rows.length !== REQUIRED_ROWS) {
    problems.push(`Expected ${REQUIRED_ROWS} prompt rows in evals/manual-pass.md, found ${rows.length}.`);
  }
  const ids = new Set(rows.map((row) => row.id));
  if (ids.size !== rows.length) problems.push("evals/manual-pass.md has duplicate prompt rows.");

  for (const row of rows) {
    if (!isResultMark(row.claudeFirst, false) || !isResultMark(row.claudeFinal, false)) {
      problems.push(`${row.id}: claude.ai first/final must both be P or F.`);
    }
    if (!isResultMark(row.chatGptFirst, false) || !isResultMark(row.chatGptFinal, false)) {
      problems.push(`${row.id}: ChatGPT first/final must both be P or F.`);
    }
    if (!isResultMark(row.desktopFirst, true) || !isResultMark(row.desktopFinal, true)) {
      problems.push(`${row.id}: Claude Desktop first/final must be P, F or —.`);
    }
    const failed =
      row.claudeFirst === "F" ||
      row.claudeFinal === "F" ||
      row.desktopFirst === "F" ||
      row.desktopFinal === "F" ||
      row.chatGptFirst === "F" ||
      row.chatGptFinal === "F";
    if (failed && !row.notes.trim()) {
      problems.push(`${row.id}: a failed result needs a note explaining what went wrong.`);
    }
  }

  const claudePasses = rows.filter((row) => row.claudeFinal === "P").length;
  const chatGptPasses = rows.filter((row) => row.chatGptFinal === "P").length;
  const desktopChecked = rows.filter((row) => row.desktopFirst !== "—" || row.desktopFinal !== "—").length;
  const desktopPasses = rows.filter((row) => row.desktopFinal === "P").length;
  const requiredPasses = Math.ceil(REQUIRED_ROWS * minPassRate);
  if (rows.length === REQUIRED_ROWS) {
    if (claudePasses < requiredPasses) {
      problems.push(`claude.ai final passes ${claudePasses}/${rows.length} are below the required ${requiredPasses} (${Math.round(minPassRate * 100)}%).`);
    }
    if (chatGptPasses < requiredPasses) {
      problems.push(`ChatGPT final passes ${chatGptPasses}/${rows.length} are below the required ${requiredPasses} (${Math.round(minPassRate * 100)}%).`);
    }
  }

  const metadata = manualPassMarkdown.match(/^\*\*Staging pass metadata:\*\*.*$/m)?.[0];
  if (!metadata) {
    problems.push("evals/manual-pass.md is missing the staging pass metadata line.");
  } else if (metadata.includes("______") || /:\s*(?:;|$)/.test(metadata.replace(/\*\*Staging pass metadata:\*\*/, ""))) {
    problems.push("Fill in every field of the staging pass metadata line in evals/manual-pass.md.");
  }

  if (!/free[-\s]+route/i.test(notesMarkdown)) {
    problems.push("NOTES.md must record the free-route reason (no Anthropic API credits).");
  }
  if (!/(no|without)[^.\n]{0,40}(anthropic|api)[^.\n]{0,30}(credit|key|billing)|(anthropic|api)[^.\n]{0,30}(unavailable|not available|no credits)/i.test(notesMarkdown)) {
    problems.push("NOTES.md must explain that no Anthropic API credits were available for the automated eval run.");
  }

  return {
    ok: problems.length === 0,
    rowCount: rows.length,
    claudePasses,
    chatGptPasses,
    desktopPasses,
    desktopChecked,
    problems,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: npm run evals:check-free-route\n\nChecks evals/manual-pass.md and NOTES.md for the free-route manual eval gate (no Anthropic API credits).");
    return;
  }
  const manualPassPath = resolve(process.cwd(), "evals/manual-pass.md");
  const notesPath = resolve(process.cwd(), "NOTES.md");
  const [manualPass, notes] = await Promise.all([
    readFile(manualPassPath, "utf8").catch(() => ""),
    readFile(notesPath, "utf8").catch(() => ""),
  ]);
  const result = evaluateFreeRouteEvidence(manualPass, notes);
  console.log(
    `Free-route manual eval evidence: ${result.rowCount}/30 rows; final passes claude.ai ${result.claudePasses}/30, ChatGPT ${result.chatGptPasses}/30, Claude Desktop ${result.desktopPasses}/30 (${result.desktopChecked} rows checked).`,
  );
  if (!result.ok) {
    for (const problem of result.problems) console.error(`- ${problem}`);
    console.error("Free-route eval gate failed: complete the manual pass evidence before a production release.");
    process.exitCode = 1;
    return;
  }
  console.log("Free-route eval gate passed (manual pass evidence complete, at least 27/30 in claude.ai and ChatGPT).");
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
