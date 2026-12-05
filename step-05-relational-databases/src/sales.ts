import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { McpIdentity } from "./identity";
import { withPostgresClient } from "./database";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareBusinessQuestion,
  describeSalesSchema,
} from "./sales-queries";

const questionSchema = z.enum(BUSINESS_QUESTIONS);
const questionInput = z.object({
  question: questionSchema.describe("Choose one of the named, fixed sales questions. SQL text is not accepted."),
  year: z.number().int().min(2000).max(2100).optional()
    .describe("Optionally restrict date-based results to one calendar year."),
  limit: z.number().int().min(1).max(50).default(20)
    .describe("Maximum result rows for ranked or grouped questions; defaults to 20."),
});
const businessRowSchema = z.object({
  label: z.string(),
  value: z.string(),
  detail: z.string().nullable(),
});
const answerOutput = z.object({
  question: questionSchema,
  rows: z.array(businessRowSchema),
});
const schemaOutput = z.object({
  tables: z.array(z.object({
    schema: z.string(),
    table: z.string(),
    columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
    primaryKey: z.array(z.string()),
    foreignKeys: z.array(z.object({
      columns: z.array(z.string()),
      references: z.string(),
      referencedColumns: z.array(z.string()),
    })),
  })),
});
const compareOutput = z.object({
  question: questionSchema,
  matches: z.boolean(),
  flatRows: z.array(businessRowSchema),
  normalizedRows: z.array(businessRowSchema),
  differences: z.array(z.object({
    label: z.string(),
    detail: z.string().nullable(),
    flatValue: z.string().nullable(),
    normalizedValue: z.string().nullable(),
  })),
  anomalies: z.object({
    flatSourceRows: z.number().int(),
    flatAtomicLines: z.number().int(),
    rowsWithMultipleValues: z.number().int(),
    normalizedLines: z.number().int(),
  }),
});

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function describeRows(rows: Array<{ label: string; value: string; detail: string | null }>): string {
  return rows.length === 0
    ? "No matching sales rows were found for this company."
    : rows.map((row) => `${row.label}: ${row.value}${row.detail ? ` (${row.detail})` : ""}`).join("\n");
}

/** Register read-only schema and fixed-question tools for the verified tenant. */
export function registerSalesTools(
  server: McpServer,
  env: Env,
  identity: McpIdentity,
): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description: "Use this when someone asks how Stockroom sales data is organized or how its tables relate. Returns table names, columns, primary keys and foreign keys for the shared schema; it never returns business rows. All companies use this same schema.",
      inputSchema: z.object({}),
      outputSchema: schemaOutput,
      annotations: { title: "Describe sales schema", readOnlyHint: true },
    },
    async () => {
      try {
        const tables = await withPostgresClient(env.DATABASE_URL, describeSalesSchema);
        return {
          content: [{ type: "text", text: `The shared sales schema has ${tables.length} tables. Primary and foreign keys are included in the structured result.` }],
          structuredContent: { tables },
        };
      } catch (error) {
        console.error("Could not describe sales schema", { message: error instanceof Error ? error.message : "Unknown error" });
        return toolError("Could not read the sales schema right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a named sales question",
      description: "Use this for a sales question the named query list supports. Choose exactly one question enum; each option runs its own fixed, parameterized SQL. Results are filtered to the company from the verified sign-in. Never send SQL or a company ID.",
      inputSchema: questionInput,
      outputSchema: answerOutput,
      annotations: { title: "Answer a sales question", readOnlyHint: true },
    },
    async ({ question, year, limit }) => {
      try {
        const rows = await withPostgresClient(env.DATABASE_URL, (client) =>
          answerBusinessQuestion(client, identity.orgId, question, { year, limit }),
        );
        return {
          content: [{ type: "text", text: describeRows(rows) }],
          structuredContent: { question, rows },
        };
      } catch (error) {
        console.error("Could not answer sales question", { message: error instanceof Error ? error.message : "Unknown error" });
        return toolError("Could not answer that sales question right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized sales",
      description: "Use this to check whether one named business question gives the same answer from the original spreadsheet table and the normalized tables. Choose a fixed question enum; the tool compares tenant-scoped results and reports source-row, atomic-line and multi-value-cell counts. It accepts no SQL and changes no data.",
      inputSchema: questionInput,
      outputSchema: compareOutput,
      annotations: { title: "Compare sales designs", readOnlyHint: true },
    },
    async ({ question, year, limit }) => {
      try {
        const comparison = await withPostgresClient(env.DATABASE_URL, (client) =>
          compareBusinessQuestion(client, identity.orgId, question, { year, limit }),
        );
        const summary = comparison.matches
          ? `The flat and normalized designs agree for ${question}.`
          : `The designs differ for ${question} in ${comparison.differences.length} result row(s).`;
        return {
          content: [{ type: "text", text: `${summary} Flat rows: ${comparison.anomalies.flatSourceRows}; atomic flat lines: ${comparison.anomalies.flatAtomicLines}; rows with multiple values: ${comparison.anomalies.rowsWithMultipleValues}; normalized lines: ${comparison.anomalies.normalizedLines}.` }],
          structuredContent: comparison,
        };
      } catch (error) {
        console.error("Could not compare sales designs", { message: error instanceof Error ? error.message : "Unknown error" });
        return toolError("Could not compare the sales designs right now. Retry shortly.");
      }
    },
  );
}
