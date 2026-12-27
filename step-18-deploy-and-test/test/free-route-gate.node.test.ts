import { describe, expect, it } from "vitest";
import {
  evaluateFreeRouteEvidence,
  parseManualPassRows,
} from "../scripts/check-free-route-evidence";

type Marks = {
  claudeFirst?: string;
  claudeFinal?: string;
  desktopFirst?: string;
  desktopFinal?: string;
  chatGptFirst?: string;
  chatGptFinal?: string;
  notes?: string;
};

const FILLED_METADATA =
  "**Staging pass metadata:** date: 2026-12-26; staging user/company: staging-test@example.com / demo-stockroom; claude.ai version: web; Claude Desktop version: 1.2; ChatGPT plan/version: Plus web; automated eval result in CI: free-route manual pass (no Anthropic API credits available).";

const GOOD_NOTES =
  "Free route used because no Anthropic API credits were available for the automated eval run. The 30-prompt manual pass is the eval evidence.";

function row(index: number, marks: Marks = {}): string {
  const {
    claudeFirst = "P",
    claudeFinal = "P",
    desktopFirst = "P",
    desktopFinal = "P",
    chatGptFirst = "P",
    chatGptFinal = "P",
    notes = "ok",
  } = marks;
  return `| prompt-${index} | staff | Do the thing | describe_schema | — | ${claudeFirst} | ${claudeFinal} | ${desktopFirst} | ${desktopFinal} | ${chatGptFirst} | ${chatGptFinal} | ${notes} |`;
}

function manualPass(rows: string[], metadata = FILLED_METADATA): string {
  return [
    "# Manual cross-client eval pass",
    "",
    "| ID | Persona | Prompt | Expected tool | Expected widget | claude.ai first | claude.ai final | Claude Desktop first | Claude Desktop final | ChatGPT first | ChatGPT final | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    metadata,
  ].join("\n");
}

function thirtyRows(overrides: Record<number, Marks> = {}): string[] {
  return Array.from({ length: 30 }, (_, index) => row(index + 1, overrides[index]));
}

describe("free-route manual eval evidence", () => {
  it("passes with 30 complete rows and at least 27 final passes in claude.ai and ChatGPT", () => {
    const rows = thirtyRows({
      0: { claudeFirst: "F", claudeFinal: "P", notes: "retried after choosing list_orders" },
      1: { chatGptFirst: "F", chatGptFinal: "P", notes: "retried once" },
    });
    expect(parseManualPassRows(manualPass(rows))).toHaveLength(30);
    const result = evaluateFreeRouteEvidence(manualPass(rows), GOOD_NOTES);
    expect(result).toMatchObject({
      ok: true,
      rowCount: 30,
      claudePasses: 30,
      chatGptPasses: 30,
      desktopPasses: 30,
      desktopChecked: 30,
      problems: [],
    });
  });

  it("allows Claude Desktop to be marked as not checked with an em dash", () => {
    const rows = thirtyRows({ 0: { desktopFirst: "—", desktopFinal: "—", notes: "Claude Desktop unavailable" } });
    const result = evaluateFreeRouteEvidence(manualPass(rows), GOOD_NOTES);
    expect(result.ok).toBe(true);
    expect(result.desktopChecked).toBe(29);
  });

  it("requires exactly 30 rows with no blanks", () => {
    const tooFew = evaluateFreeRouteEvidence(manualPass(thirtyRows().slice(0, 29)), GOOD_NOTES);
    expect(tooFew.ok).toBe(false);
    expect(tooFew.problems.join(" ")).toMatch(/Expected 30 prompt rows.*found 29/);

    const blank = evaluateFreeRouteEvidence(
      manualPass(thirtyRows({ 5: { claudeFinal: "", chatGptFirst: "" } })),
      GOOD_NOTES,
    );
    expect(blank.ok).toBe(false);
    expect(blank.problems.join(" ")).toMatch(/prompt-6: claude\.ai first\/final/);
    expect(blank.problems.join(" ")).toMatch(/prompt-6: ChatGPT first\/final/);
  });

  it("fails the 90% gate when either claude.ai or ChatGPT is below 27 of 30", () => {
    const claudeLow = Array.from({ length: 30 }, (_, index) =>
      row(index + 1, index < 4 ? { claudeFirst: "F", claudeFinal: "F", notes: "failed" } : {}),
    );
    const result = evaluateFreeRouteEvidence(manualPass(claudeLow), GOOD_NOTES);
    expect(result.ok).toBe(false);
    expect(result.claudePasses).toBe(26);
    expect(result.problems.join(" ")).toMatch(/claude\.ai final passes 26\/30/);

    const chatGptLow = Array.from({ length: 30 }, (_, index) =>
      row(index + 1, index < 3 ? { chatGptFinal: "F", notes: "failed" } : {}),
    );
    const passesAt27 = evaluateFreeRouteEvidence(manualPass(chatGptLow), GOOD_NOTES);
    expect(passesAt27.ok).toBe(true);
    expect(passesAt27.chatGptPasses).toBe(27);
  });

  it("requires a note on every failure and filled metadata", () => {
    const rows = thirtyRows({ 2: { claudeFinal: "F", notes: "" } });
    const result = evaluateFreeRouteEvidence(
      manualPass(rows, "**Staging pass metadata:** date: ______; staging user/company: ______"),
      GOOD_NOTES,
    );
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/prompt-3: a failed result needs a note/);
    expect(result.problems.join(" ")).toMatch(/metadata line/);
  });

  it("requires the free-route reason in NOTES.md", () => {
    const result = evaluateFreeRouteEvidence(manualPass(thirtyRows()), "All automated evals passed.");
    expect(result.ok).toBe(false);
    expect(result.problems.join(" ")).toMatch(/NOTES\.md must record the free-route reason/);
  });
});
