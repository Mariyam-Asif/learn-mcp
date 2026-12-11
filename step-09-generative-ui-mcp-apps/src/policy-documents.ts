/**
 * Policy documents and their passages.
 *
 * A policy file is plain Markdown: one `# Title` heading and one numbered rule
 * per line. A passage is one rule, because a rule is exactly what an answer
 * cites. Whole-document chunks point a citation at a document rather than the
 * sentence that answered, so a reader cannot check it quickly.
 *
 * The source line number is kept with each passage, so a citation such as
 * "Discounts, line 4" can be checked against the file.
 */

export type PolicyPassage = {
  /** 1-based line in the source file. */
  line: number;
  content: string;
};

export type PolicyDocument = {
  /** The file slug, such as `discounts.md`; stable across versions. */
  documentId: string;
  title: string;
  passages: PolicyPassage[];
};

/**
 * Limits for a document an admin sends through the tool.
 *
 * They keep one call inside the database's row size, a model's context budget
 * and the AI binding's request size. A document over a limit is refused as a
 * whole; nothing is truncated, because a silently dropped rule looks like a
 * policy that does not exist.
 */
export const POLICY_DOCUMENT_LIMITS = {
  maxCharacters: 20_000,
  maxRules: 100,
  maxRuleLength: 2_000,
} as const;

/** A document the parser refuses, with a message an admin can act on. */
export class PolicyDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyDocumentError";
  }
}

const documentIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const numberedRulePattern = /^(\d+)\.\s+(.+)$/;

/**
 * Parse one policy file into one passage per rule.
 *
 * Blank lines and headings are skipped, but any other line must be a numbered
 * rule. Failing loudly here is better than quietly dropping a line an admin
 * thought they had added, because a missing rule looks like an abstention.
 */
export function parsePolicyDocument(
  documentId: string,
  source: string,
): PolicyDocument {
  if (!documentIdPattern.test(documentId)) {
    throw new PolicyDocumentError(
      `Policy document id "${documentId}" must be a lowercase file slug such as "discounts.md".`,
    );
  }
  if (source.length > POLICY_DOCUMENT_LIMITS.maxCharacters) {
    throw new PolicyDocumentError(
      `${documentId}: the document is ${source.length} characters; the limit is ${POLICY_DOCUMENT_LIMITS.maxCharacters}. Split it into smaller documents.`,
    );
  }

  let title: string | undefined;
  const passages: PolicyPassage[] = [];

  source.split(/\r?\n/).forEach((rawLine, index) => {
    const line = index + 1;
    const text = rawLine.trim();
    if (text.length === 0) return;

    if (text.startsWith("#")) {
      if (title === undefined && /^#\s+\S/.test(text)) {
        title = text.replace(/^#\s+/, "").trim();
      }
      return;
    }

    const rule = numberedRulePattern.exec(text);
    if (!rule) {
      throw new PolicyDocumentError(
        `${documentId}, line ${line}: expected a numbered rule like "1. ...", found "${text}".`,
      );
    }

    const number = Number(rule[1]);
    const content = rule[2]!.trim();
    const expected = passages.length + 1;
    if (number !== expected) {
      throw new PolicyDocumentError(
        `${documentId}, line ${line}: rule ${number} follows rule ${expected - 1}; number rules 1, 2, 3, ... in order.`,
      );
    }
    if (content.length < 3) {
      throw new PolicyDocumentError(
        `${documentId}, line ${line}: the rule text is too short.`,
      );
    }
    if (content.length > POLICY_DOCUMENT_LIMITS.maxRuleLength) {
      throw new PolicyDocumentError(
        `${documentId}, line ${line}: the rule is ${content.length} characters; the limit is ${POLICY_DOCUMENT_LIMITS.maxRuleLength}. Split it into shorter rules.`,
      );
    }
    if (passages.length >= POLICY_DOCUMENT_LIMITS.maxRules) {
      throw new PolicyDocumentError(
        `${documentId}: the document has more than ${POLICY_DOCUMENT_LIMITS.maxRules} rules; split it into smaller documents.`,
      );
    }
    passages.push({ line, content });
  });

  if (title === undefined) {
    throw new PolicyDocumentError(
      `${documentId}: add a "# Title" heading so citations name the document.`,
    );
  }
  if (passages.length === 0) {
    throw new PolicyDocumentError(
      `${documentId}: add at least one numbered rule.`,
    );
  }

  return { documentId, title, passages };
}
