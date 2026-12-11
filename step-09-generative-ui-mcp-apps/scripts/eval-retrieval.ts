import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { z } from "zod";
import { forTenant, withPostgresClient } from "../src/database";
import type { Embedder } from "../src/embeddings";
import {
  MAX_POLICY_PASSAGES,
  searchPolicyPassages,
  similarityThreshold,
  type PolicyPassageMatch,
} from "../src/semantic-search";
import { createScriptEmbedder } from "./embed-policies";
import {
  readDatabaseUrl,
  readEnterpriseDatabaseUrl,
  readLocalVar,
} from "./migrate";

/**
 * Measure retrieval against a fixed question set.
 *
 * A search that looks good in one demo can be worse after a model change,
 * another chunking rule, or a new threshold. This script asks the same
 * questions every time and checks two numbers: whether the expected rule is in
 * the top three, and whether the questions the policies do not answer abstain.
 * A drop below the minimum in `evals/retrieval.json` fails the run.
 *
 * The script uses the same embedder and search function as the tools. In CI it
 * runs with the deterministic test embedder, so it needs no network and no
 * Cloudflare login. Against the real branch it runs with `bge-m3`, which is how
 * the threshold was chosen.
 */

const companySchema = z.enum(["shared", "dedicated"]);
const expectedSchema = z.union([
  z.literal("abstain"),
  z.object({
    documentId: z.string().min(1),
    line: z.number().int().positive(),
  }),
]);

const questionSchema = z.object({
  id: z.string().min(1),
  company: companySchema,
  question: z.string().trim().min(3),
  expected: expectedSchema,
});

const companyConfigSchema = z.object({
  orgVariable: z.string().min(1),
  connection: z.enum(["shared", "enterprise"]),
});

const evalFileSchema = z.object({
  version: z.literal(1),
  description: z.string().min(1),
  topK: z.number().int().min(1).max(MAX_POLICY_PASSAGES),
  companies: z.object({
    shared: companyConfigSchema,
    dedicated: companyConfigSchema,
  }),
  minimums: z.record(
    z.string(),
    z.object({
      foundInTopThree: z.number().int().nonnegative(),
      correctAbstentions: z.number().int().nonnegative(),
    }),
  ),
  questions: z.array(questionSchema).min(1),
});

export type RetrievalQuestion = z.infer<typeof questionSchema>;
export type RetrievalEvalFile = z.infer<typeof evalFileSchema>;

/**
 * Check the shape and the learning contract of the question set.
 *
 * Six questions per company, five answerable and one off-topic, is what makes
 * the two numbers comparable with the next run. A question set that quietly
 * grows or loses an abstention question would move the score without measuring
 * anything.
 */
export function parseRetrievalEval(source: string): RetrievalEvalFile {
  const parsed = evalFileSchema.parse(JSON.parse(source));

  const ids = new Set<string>();
  for (const question of parsed.questions) {
    if (ids.has(question.id)) {
      throw new Error(`Question id "${question.id}" appears twice.`);
    }
    ids.add(question.id);
  }

  for (const company of companySchema.options) {
    const questions = parsed.questions.filter(
      (question) => question.company === company,
    );
    if (questions.length !== 6) {
      throw new Error(
        `Company "${company}" has ${questions.length} questions; the question set needs six.`,
      );
    }
    const answerable = questions.filter(
      (question) => question.expected !== "abstain",
    ).length;
    if (answerable !== 5) {
      throw new Error(
        `Company "${company}" has ${answerable} answerable questions; the question set needs five and one off-topic.`,
      );
    }
  }

  return parsed;
}

export async function loadRetrievalEval(
  path = resolve(process.cwd(), "evals/retrieval.json"),
): Promise<RetrievalEvalFile> {
  return parseRetrievalEval(await readFile(path, "utf8"));
}

export type RetrievalOutcome = {
  question: RetrievalQuestion;
  passages: PolicyPassageMatch[];
  passed: boolean;
};

export type RetrievalReport = {
  model: string;
  threshold: number;
  topK: number;
  outcomes: RetrievalOutcome[];
  perCompany: Record<
    z.infer<typeof companySchema>,
    {
      foundInTopThree: number;
      answerable: number;
      correctAbstentions: number;
      abstainQuestions: number;
    }
  >;
  foundInTopThree: number;
  answerable: number;
  correctAbstentions: number;
  abstainQuestions: number;
};

/**
 * Run every question against the company's own database.
 *
 * The companies are read through `forTenant`, so the search runs with the
 * company set and row-level security active, exactly as it does in a request.
 * The org ids come from the operator's environment, never from the question
 * file, so the same eval can run against the demo companies or a CI fixture.
 */
export async function evaluateRetrieval(options: {
  evalFile: RetrievalEvalFile;
  embedder: Embedder;
  threshold: number;
  databases: Record<
    z.infer<typeof companySchema>,
    string
  >;
  orgIds: Record<z.infer<typeof companySchema>, string>;
}): Promise<RetrievalReport> {
  const { evalFile, embedder, threshold, databases, orgIds } = options;
  const questions = evalFile.questions;
  const embeddings = await embedder.embed(
    questions.map((question) => question.question),
  );
  if (embeddings.length !== questions.length) {
    throw new Error(
      `The embedder returned ${embeddings.length} vectors for ${questions.length} questions.`,
    );
  }

  const outcomes: RetrievalOutcome[] = [];
  for (const company of companySchema.options) {
    const positions = questions
      .map((question, index) => ({ question, index }))
      .filter(({ question }) => question.company === company);
    if (positions.length === 0) continue;

    await withPostgresClient(databases[company], async (client) => {
      for (const { question, index } of positions) {
        const passages = await forTenant(
          client,
          { orgId: orgIds[company] },
          (tenant) =>
            searchPolicyPassages(tenant, orgIds[company], embeddings[index]!, {
              model: embedder.model,
              threshold,
              limit: evalFile.topK,
            }),
        );
        const expected = question.expected;
        const passed =
          expected === "abstain"
            ? passages.length === 0
            : passages.some(
                (passage) =>
                  passage.documentId === expected.documentId &&
                  passage.line === expected.line,
              );
        outcomes.push({ question, passages, passed });
      }
    });
  }

  // Keep the report in the file's order, not the company loop's order.
  outcomes.sort(
    (left, right) =>
      questions.indexOf(left.question) - questions.indexOf(right.question),
  );

  const perCompany = Object.fromEntries(
    companySchema.options.map((company) => {
      const companyOutcomes = outcomes.filter(
        (outcome) => outcome.question.company === company,
      );
      const answerable = companyOutcomes.filter(
        (outcome) => outcome.question.expected !== "abstain",
      );
      const abstain = companyOutcomes.filter(
        (outcome) => outcome.question.expected === "abstain",
      );
      return [
        company,
        {
          foundInTopThree: answerable.filter((outcome) => outcome.passed).length,
          answerable: answerable.length,
          correctAbstentions: abstain.filter((outcome) => outcome.passed).length,
          abstainQuestions: abstain.length,
        },
      ];
    }),
  ) as RetrievalReport["perCompany"];

  const answerableOutcomes = outcomes.filter(
    (outcome) => outcome.question.expected !== "abstain",
  );
  const abstainOutcomes = outcomes.filter(
    (outcome) => outcome.question.expected === "abstain",
  );

  return {
    model: embedder.model,
    threshold,
    topK: evalFile.topK,
    outcomes,
    perCompany,
    foundInTopThree: answerableOutcomes.filter((outcome) => outcome.passed)
      .length,
    answerable: answerableOutcomes.length,
    correctAbstentions: abstainOutcomes.filter((outcome) => outcome.passed)
      .length,
    abstainQuestions: abstainOutcomes.length,
  };
}

function percent(value: number, total: number): string {
  if (total === 0) return "0%";
  return `${Math.round((value / total) * 100)}%`;
}

function displayExpected(question: RetrievalQuestion): string {
  return question.expected === "abstain"
    ? "abstain"
    : `${question.expected.documentId} line ${question.expected.line}`;
}

function displayPassages(passages: PolicyPassageMatch[]): string {
  if (passages.length === 0) return "  (nothing above the threshold)";
  return passages
    .map(
      (passage) =>
        `  ${passage.similarity.toFixed(4)}  ${passage.documentId} line ${passage.line}: ${passage.content}`,
    )
    .join("\n");
}

function readFlag(args: string[], name: string): string | undefined {
  const index = args.findIndex(
    (arg) => arg === name || arg.startsWith(`${name}=`),
  );
  if (index < 0) return undefined;
  return args[index]?.startsWith(`${name}=`)
    ? args[index]!.slice(name.length + 1)
    : args[index + 1];
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const evalFile = await loadRetrievalEval();
  const { embedder, mode } = await createScriptEmbedder();

  const thresholdArgument = readFlag(args, "--threshold");
  const threshold =
    thresholdArgument === undefined
      ? similarityThreshold(embedder.model)
      : Number(thresholdArgument);
  if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) {
    throw new Error(
      `--threshold must be a number from -1 to 1, not "${thresholdArgument}".`,
    );
  }
  const verbose = args.includes("--verbose");

  const connectionStrings = {
    shared: await readDatabaseUrl(),
    enterprise: await readEnterpriseDatabaseUrl(),
  } as const;
  // Which database serves each company is part of the question set: a dedicated
  // company's passages live in the enterprise database, not the shared one.
  const databases = {
    shared: connectionStrings[evalFile.companies.shared.connection],
    dedicated: connectionStrings[evalFile.companies.dedicated.connection],
  } as const;
  const orgIds = {
    shared: await readLocalVar(evalFile.companies.shared.orgVariable),
    dedicated: await readLocalVar(
      evalFile.companies.dedicated.orgVariable,
    ),
  };
  for (const company of companySchema.options) {
    if (!orgIds[company]) {
      throw new Error(
        `Set ${evalFile.companies[company].orgVariable} in .dev.vars or the environment to the ${company} company's organization id.`,
      );
    }
  }

  const report = await evaluateRetrieval({
    evalFile,
    embedder,
    threshold,
    databases,
    orgIds: orgIds as Record<z.infer<typeof companySchema>, string>,
  });

  console.log(
    `Retrieval eval: ${report.outcomes.length} questions, model ${report.model} ` +
      `(${mode}), threshold ${report.threshold.toFixed(2)}, top ${report.topK}.`,
  );
  for (const company of companySchema.options) {
    const summary = report.perCompany[company];
    console.log(
      `${company}: found ${summary.foundInTopThree}/${summary.answerable} ` +
        `(${percent(summary.foundInTopThree, summary.answerable)}), ` +
        `abstained ${summary.correctAbstentions}/${summary.abstainQuestions} ` +
        `(${percent(summary.correctAbstentions, summary.abstainQuestions)}).`,
    );
  }
  console.log(
    `found-in-top-three: ${report.foundInTopThree}/${report.answerable} ` +
      `(${percent(report.foundInTopThree, report.answerable)}).`,
  );
  console.log(
    `correct abstentions: ${report.correctAbstentions}/${report.abstainQuestions} ` +
      `(${percent(report.correctAbstentions, report.abstainQuestions)}).`,
  );

  for (const outcome of report.outcomes) {
    if (outcome.passed && !verbose) continue;
    console.log(
      `\n${outcome.passed ? "PASS" : "MISS"} ${outcome.question.id}: ${outcome.question.question}`,
    );
    console.log(`  expected: ${displayExpected(outcome.question)}`);
    console.log("  got:");
    console.log(displayPassages(outcome.passages));
  }

  const minimum = evalFile.minimums[report.model];
  if (!minimum) {
    throw new Error(
      `evals/retrieval.json has no minimums for embedding model "${report.model}". Add one so a run can be judged.`,
    );
  }
  const meetsMinimum =
    report.foundInTopThree >= minimum.foundInTopThree &&
    report.correctAbstentions >= minimum.correctAbstentions;

  console.log(
    `\nMinimums for ${report.model}: found-in-top-three ${minimum.foundInTopThree}, ` +
      `correct abstentions ${minimum.correctAbstentions}.`,
  );
  if (!meetsMinimum) {
    console.error("FAIL: retrieval is below the recorded minimum.");
    process.exitCode = 1;
  } else {
    console.log("PASS: retrieval meets the recorded minimum.");
  }
}
