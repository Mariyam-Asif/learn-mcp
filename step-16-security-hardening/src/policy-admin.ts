import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { embedderFromEnv } from "./embeddings";
import {
  parsePolicyDocument,
  POLICY_DOCUMENT_LIMITS,
  PolicyDocumentError,
} from "./policy-documents";
import { replacePolicyDocument } from "./policy-store";
import type { TenantContext } from "./tenant";
import { withTenantDatabase } from "./tenant-router";
import type { UserState } from "./user-state";
import { writeLimitError } from "./write-limit";

/**
 * Admin-only policy editing.
 *
 * The document is parsed and embedded before any database work, so a malformed
 * rule or an embedding failure costs nothing but the attempt. The replacement
 * then runs in one tenant transaction: old passages deleted, document row
 * upserted, new passages inserted. A failure leaves the previous version whole.
 */

const addPolicyDocumentInput = z.object({
  documentId: z.string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "Use a lowercase file slug such as returns.md.")
    .describe("Stable file-style id for the document, such as returns.md. Saving again with the same id replaces the earlier version."),
  content: z.string().min(1).max(POLICY_DOCUMENT_LIMITS.maxCharacters)
    .describe(
      `The policy as Markdown: a "# Title" heading, then one numbered rule per line. ` +
        `Up to ${POLICY_DOCUMENT_LIMITS.maxRules} rules, each up to ${POLICY_DOCUMENT_LIMITS.maxRuleLength} characters.`,
    ),
});

const addPolicyDocumentOutput = z.object({
  documentId: z.string(),
  title: z.string(),
  passageCount: z.number().int(),
  embeddingModel: z.string(),
});

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Register the admin-only policy document tool for the verified tenant. */
export function registerPolicyAdminTools(
  server: McpServer,
  env: Env,
  ctx: TenantContext,
  userState: DurableObjectStub<UserState>,
): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Use this only when a company admin asks to add or replace a sales policy document. Send a stable file-style id " +
        "such as returns.md and the document as Markdown: a \"# Title\" heading, then one numbered rule per line. " +
        "The tool splits it into one passage per rule with its line number, embeds the passages, and replaces the " +
        "previous version of that document for this company in one transaction. Admin only; a member's call is refused. " +
        "The company comes from the verified sign-in, never from arguments.",
      inputSchema: addPolicyDocumentInput,
      outputSchema: addPolicyDocumentOutput,
      annotations: {
        title: "Add or replace policy document",
        readOnlyHint: false,
        // The previous version's passages are deleted, so this is destructive.
        destructiveHint: true,
        // The same id and text leave the same rules stored; only updated_at moves.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, content }) => {
      if (ctx.role !== "admin") {
        return toolError(
          "Forbidden (403): only company admins can add or replace policy documents.",
        );
      }

      const limited = await writeLimitError(userState);
      if (limited) return limited;

      try {
        const document = parsePolicyDocument(documentId, content);

        // Parse before embedding, so a bad document never spends a model call.
        const embedder = embedderFromEnv(env);
        const embeddings = await embedder.embed(
          document.passages.map((passage) => passage.content),
        );

        await withTenantDatabase(env, ctx, (tenantClient) =>
          replacePolicyDocument(
            tenantClient,
            ctx.orgId,
            document,
            embeddings,
            embedder.model,
          ),
        );

        return {
          content: [{
            type: "text",
            text:
              `Saved "${document.title}" (${document.documentId}) with ${document.passages.length} passage(s) ` +
              "for this company, replacing any earlier version. Every rule keeps its line number for citations.",
          }],
          structuredContent: {
            documentId: document.documentId,
            title: document.title,
            passageCount: document.passages.length,
            embeddingModel: embedder.model,
          },
        };
      } catch (error) {
        if (error instanceof PolicyDocumentError) {
          return toolError("The policy document did not pass validation. Check its file slug, title, numbered rules and documented size limits.");
        }
        console.error("Could not replace the policy document", {
          failure: "operation_failed",
        });
        return toolError("Could not save the policy document right now. Retry shortly.");
      }
    },
  );
}
