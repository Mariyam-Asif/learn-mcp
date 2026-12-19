import { describe, expect, it } from "vitest";
import { loadPolicyDocuments } from "../../scripts/embed-policies";
import { loadRetrievalEval, parseRetrievalEval } from "../../scripts/eval-retrieval";

/**
 * The question set is only useful if its expected source still exists.
 *
 * A changed policy file could move a rule to another line without changing the
 * answer, and then the eval would report a miss that has nothing to do with
 * retrieval. This check fails first, naming the question and the policy file.
 */
describe("the retrieval question set", () => {
  it("points every answerable question at a real document and line", async () => {
    const evalFile = await loadRetrievalEval();
    expect(evalFile.questions).toHaveLength(12);

    for (const company of ["shared", "dedicated"] as const) {
      const documents = await loadPolicyDocuments(company);
      const byId = new Map(
        documents.map((document) => [document.documentId, document]),
      );

      for (const question of evalFile.questions.filter(
        (item) => item.company === company,
      )) {
        const expected = question.expected;
        if (expected === "abstain") {
          expect(question.id).toContain("off-topic");
          continue;
        }

        const document = byId.get(expected.documentId);
        expect(
          document,
          `${question.id}: ${expected.documentId} is not in policies/${company}`,
        ).toBeDefined();
        expect(
          document!.passages.some(
            (passage) => passage.line === expected.line,
          ),
          `${question.id}: ${expected.documentId} has no line ${expected.line}`,
        ).toBe(true);
      }
    }
  });

  it("refuses a set that loses a question from a company", async () => {
    const evalFile = await loadRetrievalEval();
    const shortened = {
      ...evalFile,
      questions: evalFile.questions.filter(
        (question) => question.id !== "dedicated-off-topic",
      ),
    };
    expect(() => parseRetrievalEval(JSON.stringify(shortened))).toThrow(
      /needs six/,
    );
  });

  it("refuses a set that repeats a question id", async () => {
    const evalFile = await loadRetrievalEval();
    const duplicated = {
      ...evalFile,
      questions: [evalFile.questions[0]!, ...evalFile.questions],
    };
    expect(() => parseRetrievalEval(JSON.stringify(duplicated))).toThrow(
      /appears twice/,
    );
  });
});
