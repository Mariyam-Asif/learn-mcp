import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { embedderFromEnv } from "./embeddings";
import {
  DEFAULT_PRODUCT_MATCHES,
  findProductsByMeaning,
  MAX_POLICY_PASSAGES,
  MAX_PRODUCT_MATCHES,
  searchPolicyPassages,
  type PolicyPassageMatch,
  type ProductMatch,
} from "./semantic-search";
import type { TenantContext } from "./tenant";
import { withTenantDatabase } from "./tenant-router";

/**
 * The two search-by-meaning tools.
 *
 * Both embed the question first, then run one tenant transaction for the
 * database lookup. Embedding outside the transaction keeps a network call from
 * holding a database connection open; the transaction still sets the company
 * before any row is read, so the search cannot see another company's data.
 */

export const POLICY_ABSTAIN_MESSAGE =
  "No passage in this company's sales policies was close enough to the question. Tell the person the policies don't cover it, and don't answer from general knowledge or from another company's rules.";

export const PRODUCT_ABSTAIN_MESSAGE =
  "No product description in this company's catalog was close enough to the query. Tell the person you couldn't find a matching product, and don't invent a product or offer another company's catalog.";

const policySearchInput = z.object({
  question: z.string().trim().min(3).max(500)
    .describe("The policy question in the person's own words, for example \"can a new customer get a discount?\"."),
}).strict();

const policyPassageSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  line: z.number().int(),
  content: z.string(),
  similarity: z.number(),
});

const policySearchOutput = z.object({
  question: z.string(),
  passages: z.array(policyPassageSchema),
  abstained: z.boolean(),
  message: z.string(),
});

const findProductsInput = z.object({
  query: z.string().trim().min(2).max(300)
    .describe("What the product should be or do, in the buyer's own words, for example \"something for keeping vaccines cold\"."),
  limit: z.number().int().min(1).max(MAX_PRODUCT_MATCHES).default(DEFAULT_PRODUCT_MATCHES)
    .describe(`Maximum product matches to return; defaults to ${DEFAULT_PRODUCT_MATCHES} and never exceeds ${MAX_PRODUCT_MATCHES}.`),
}).strict();

const productMatchSchema = z.object({
  productId: z.string(),
  name: z.string(),
  description: z.string(),
  unitPrice: z.string(),
  similarity: z.number(),
});

const findProductsOutput = z.object({
  query: z.string(),
  products: z.array(productMatchSchema),
  abstained: z.boolean(),
  message: z.string(),
});

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function policyMessage(passages: PolicyPassageMatch[]): string {
  return passages.length === 0
    ? POLICY_ABSTAIN_MESSAGE
    : `Found ${passages.length} passage(s) in this company's sales policies. Cite the document and line for every rule you use.`;
}

function productMessage(products: ProductMatch[]): string {
  return products.length === 0
    ? PRODUCT_ABSTAIN_MESSAGE
    : `Found ${products.length} product(s) by meaning. Cite the product name, and use the description shown here.`;
}

function remember(tool: string, error: unknown): void {
  console.error("Semantic search failed", {
    tool,
    failure: "operation_failed",
  });
}

/** Register the read-only policy and product search tools for the verified tenant. */
export function registerSearchTools(
  server: McpServer,
  env: Env,
  ctx: TenantContext,
): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies",
      description:
        "Use this when someone asks about this company's sales policies, such as discounts, returns or credit terms. " +
        "It searches only the company's policy documents; for company-specific playbook settings such as saved sales targets, product terms and sign-off steps, use get_company_playbook instead. " +
        "It embeds the question with the same model as the stored passages, then returns up to " +
        `${MAX_POLICY_PASSAGES} passages from this company's own documents, each with its document, line and similarity. ` +
        "Always cite the document and line in your answer. If abstained is true, say the policies don't cover the question; " +
        "don't answer from general knowledge or from another company's rules. The company comes from the verified sign-in, " +
        "never from arguments.",
      inputSchema: policySearchInput,
      outputSchema: policySearchOutput,
      annotations: { title: "Search sales policies", readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        // The question and the stored passages must come from one model. The
        // embedder enforces the 1,024-number shape, and the query only reads
        // rows written by that same model.
        const embedder = embedderFromEnv(env);
        const [embedding] = await embedder.embed([question]);
        const passages = await withTenantDatabase(env, ctx, (tenantClient) =>
          searchPolicyPassages(tenantClient, ctx.orgId, embedding!, {
            model: embedder.model,
          }),
        );

        const message = policyMessage(passages);
        const lines = passages.map(
          (passage) =>
            `- ${passage.title} (${passage.documentId}), line ${passage.line}, similarity ${passage.similarity.toFixed(2)}: ${passage.content}`,
        );
        return {
          content: [{
            type: "text",
            text: [message, ...lines].join("\n"),
          }],
          structuredContent: {
            question,
            passages,
            abstained: passages.length === 0,
            message,
          },
        };
      } catch (error) {
        remember("search_sales_policy", error);
        return toolError("Could not search the sales policies right now. Retry shortly.");
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Use this when someone describes a product they need, for example \"something for keeping vaccines cold\", " +
        "rather than giving its exact name. It searches this company's product descriptions by meaning and returns " +
        "matches with the product name, description, current unit price and similarity. Cite the product name, and quote " +
        "only the description returned here. If abstained is true, say no matching product was found; never invent one or " +
        "offer another company's product. The company comes from the verified sign-in, never from arguments.",
      inputSchema: findProductsInput,
      outputSchema: findProductsOutput,
      annotations: { title: "Find products by meaning", readOnlyHint: true },
    },
    async ({ query, limit }) => {
      try {
        const embedder = embedderFromEnv(env);
        const [embedding] = await embedder.embed([query]);
        const products = await withTenantDatabase(env, ctx, (tenantClient) =>
          findProductsByMeaning(tenantClient, ctx.orgId, embedding!, {
            model: embedder.model,
            limit,
          }),
        );

        const message = productMessage(products);
        const lines = products.map(
          (product) =>
            `- ${product.name} (${product.unitPrice}), similarity ${product.similarity.toFixed(2)}: ${product.description}`,
        );
        return {
          content: [{
            type: "text",
            text: [message, ...lines].join("\n"),
          }],
          structuredContent: {
            query,
            products,
            abstained: products.length === 0,
            message,
          },
        };
      } catch (error) {
        remember("find_products", error);
        return toolError("Could not search the product catalog right now. Retry shortly.");
      }
    },
  );
}
