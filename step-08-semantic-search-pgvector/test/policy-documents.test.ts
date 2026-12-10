import { describe, expect, it } from "vitest";
import {
  parsePolicyDocument,
  POLICY_DOCUMENT_LIMITS,
  PolicyDocumentError,
} from "../src/policy-documents";

const valid = `# Discounts

1. New customers may receive up to 15% off their first order.
2. A discount above 15% needs written approval from the sales manager.
`;

describe("the policy document parser", () => {
  it("keeps one passage per rule with its source line number", () => {
    const document = parsePolicyDocument("discounts.md", valid);
    expect(document.title).toBe("Discounts");
    expect(document.passages).toEqual([
      {
        line: 3,
        content: "New customers may receive up to 15% off their first order.",
      },
      {
        line: 4,
        content: "A discount above 15% needs written approval from the sales manager.",
      },
    ]);
  });

  it("handles Windows line endings", () => {
    const document = parsePolicyDocument(
      "returns.md",
      "# Returns\r\n\r\n1. Unopened stock may be returned within 30 days.\r\n",
    );
    expect(document.passages).toEqual([
      { line: 3, content: "Unopened stock may be returned within 30 days." },
    ]);
  });

  it("rejects a line that is not a numbered rule", () => {
    expect(() =>
      parsePolicyDocument("discounts.md", "# Discounts\n\nAsk a manager for help.\n"),
    ).toThrow(/line 3.*numbered rule/i);
  });

  it("rejects rules that skip or repeat a number", () => {
    expect(() =>
      parsePolicyDocument("discounts.md", "# Discounts\n\n1. One.\n3. Three.\n"),
    ).toThrow(/rule 3 follows rule 1/);
  });

  it("rejects a document without a title or a rule", () => {
    expect(() => parsePolicyDocument("discounts.md", "1. One.\n")).toThrow(
      /# Title/,
    );
    expect(() =>
      parsePolicyDocument("discounts.md", "# Discounts\n\n"),
    ).toThrow(/at least one numbered rule/);
  });

  it("rejects a document id that is not a file slug", () => {
    expect(() => parsePolicyDocument("../Discounts", valid)).toThrow(
      /lowercase file slug/,
    );
  });

  it("rejects a document over the size limits instead of truncating it", () => {
    expect(() =>
      parsePolicyDocument("big.md", "x".repeat(POLICY_DOCUMENT_LIMITS.maxCharacters + 1)),
    ).toThrow(/characters; the limit is 20000/);

    const tooManyRules = `# Too many\n\n${Array.from(
      { length: POLICY_DOCUMENT_LIMITS.maxRules + 1 },
      (_, index) => `${index + 1}. Rule ${index + 1}.`,
    ).join("\n")}`;
    expect(() => parsePolicyDocument("big.md", tooManyRules)).toThrow(
      /more than 100 rules/,
    );

    expect(() =>
      parsePolicyDocument(
        "big.md",
        `# Long rule\n\n1. ${"x".repeat(POLICY_DOCUMENT_LIMITS.maxRuleLength + 1)}`,
      ),
    ).toThrow(/the rule is 2001 characters; the limit is 2000/);
  });

  it("throws a typed error so a tool can tell a bad document from a failure", () => {
    expect(() => parsePolicyDocument("", valid)).toThrow(PolicyDocumentError);
  });
});
