import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePolicyDocument, type PolicyDocument } from "../src/policy-documents";
import { requestedCompanies } from "../scripts/embed-policies";

const companies = ["shared", "dedicated"] as const;
const expectedFiles = ["credit-terms.md", "discounts.md", "returns.md"];

async function readDocument(
  company: (typeof companies)[number],
  file: string,
): Promise<PolicyDocument> {
  const path = resolve(process.cwd(), "policies", company, file);
  return parsePolicyDocument(file, await readFile(path, "utf8"));
}

function discountLimitForNewCustomers(document: PolicyDocument): number {
  const rule = document.passages.find((passage) =>
    /new customers/i.test(passage.content),
  );
  const match = rule?.content.match(/up to (\d+)%/);
  if (!match) throw new Error(`No new-customer discount limit in ${document.documentId}.`);
  return Number(match[1]);
}

describe("the embed script's company selection", () => {
  it("loads both companies by default and one when asked", () => {
    expect(requestedCompanies([])).toEqual(["shared", "dedicated"]);
    expect(requestedCompanies(["--company", "dedicated"])).toEqual(["dedicated"]);
    expect(requestedCompanies(["--company=shared"])).toEqual(["shared"]);
    expect(() => requestedCompanies(["--company", "both"])).toThrow(
      /shared\|dedicated/,
    );
  });
});

describe("the committed policy files", () => {
  it("parse into one passage per numbered rule, with checkable line numbers", async () => {
    for (const company of companies) {
      const directory = resolve(process.cwd(), "policies", company);
      const files = (await readdir(directory))
        .filter((entry) => entry.endsWith(".md"))
        .sort();
      expect(files).toEqual(expectedFiles);

      for (const file of files) {
        const source = await readFile(join(directory, file), "utf8");
        const document = parsePolicyDocument(file, source);

        expect(document.documentId).toBe(file);
        expect(document.title.length).toBeGreaterThan(0);
        expect(document.passages.length).toBeGreaterThanOrEqual(4);

        // Every numbered line becomes exactly one passage, and no line is lost.
        const numberedLines = source
          .split(/\r?\n/)
          .filter((line) => /^\d+\.\s+\S/.test(line.trim())).length;
        expect(document.passages).toHaveLength(numberedLines);

        const sourceLines = source.split(/\r?\n/);
        for (const passage of document.passages) {
          expect(sourceLines[passage.line - 1]?.trim()).toContain(passage.content);
        }
      }
    }
  });

  it("gives the dedicated company a lower discount limit than the shared one", async () => {
    const shared = discountLimitForNewCustomers(
      await readDocument("shared", "discounts.md"),
    );
    const dedicated = discountLimitForNewCustomers(
      await readDocument("dedicated", "discounts.md"),
    );

    expect(shared).toBe(15);
    expect(dedicated).toBe(8);
    expect(dedicated).toBeLessThan(shared);
  });

  it("keeps the same discount question answerable in both companies' own words", async () => {
    for (const company of companies) {
      const document = await readDocument(company, "discounts.md");
      expect(
        document.passages.some((passage) => /new customers may receive up to/i.test(passage.content)),
      ).toBe(true);
    }
  });
});
