import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { forTenant, withPostgresClient } from "../src/database";
import {
  createTestEmbedder,
  createWorkersAiRestEmbedder,
  parseEmbeddingMode,
  toVectorLiteral,
  type Embedder,
} from "../src/embeddings";
import { parsePolicyDocument, type PolicyDocument } from "../src/policy-documents";
import { replacePolicyDocument } from "../src/policy-store";
import {
  readDatabaseUrl,
  readEnterpriseDatabaseUrl,
  readLocalVar,
} from "./migrate";

/**
 * Load each demo company's policy files into its own tenant database.
 *
 * The Worker reads policies through the tenant router, so the shared company's
 * rows belong in the shared database and the dedicated company's rows in the
 * enterprise database. This script writes as the owner (which bypasses RLS on
 * Neon), but still opens one transaction with `forTenant`, so the rows are
 * written under the same company the Worker will read them with.
 *
 * Usage:
 *   npm run embed                    # both companies
 *   npm run embed -- --company shared
 *   EMBEDDINGS_MODE=test npm run embed
 */

export type PolicyCompany = "shared" | "dedicated";

export const POLICY_COMPANIES: Record<
  PolicyCompany,
  { orgVariable: string; databaseUrl: () => Promise<string> }
> = {
  shared: {
    orgVariable: "POLICY_ORG_SHARED",
    databaseUrl: readDatabaseUrl,
  },
  dedicated: {
    orgVariable: "POLICY_ORG_DEDICATED",
    databaseUrl: readEnterpriseDatabaseUrl,
  },
};

export function requestedCompanies(args: string[]): PolicyCompany[] {
  const index = args.findIndex(
    (arg) => arg === "--company" || arg.startsWith("--company="),
  );
  if (index < 0) return ["shared", "dedicated"];

  const value = args[index]?.startsWith("--company=")
    ? args[index]!.slice("--company=".length)
    : args[index + 1];
  if (value !== "shared" && value !== "dedicated") {
    throw new Error("Usage: npm run embed -- --company shared|dedicated");
  }
  return [value];
}

/** Read one company's policy folder, one parsed document per `.md` file. */
export async function loadPolicyDocuments(
  company: PolicyCompany,
  rootDirectory = process.cwd(),
): Promise<PolicyDocument[]> {
  const directory = resolve(rootDirectory, "policies", company);
  const files = (await readdir(directory))
    .filter((entry) => entry.endsWith(".md"))
    .sort();
  if (files.length === 0) {
    throw new Error(`No policy files found in ${directory}.`);
  }

  return Promise.all(
    files.map(async (file) => {
      const source = await readFile(join(directory, file), "utf8");
      return parsePolicyDocument(file, source);
    }),
  );
}

/**
 * Embed every rule and replace each document in one transaction.
 *
 * A document is replaced, never edited in place: its old passages are deleted,
 * then the new text and embeddings are inserted together. A stored vector can
 * therefore never describe older text, which is why no hash guard is needed yet.
 */
export async function embedCompanyPolicies(options: {
  orgId: string;
  connectionString: string;
  documents: PolicyDocument[];
  embedder: Embedder;
}): Promise<{ documents: number; passages: number }> {
  const { orgId, connectionString, documents, embedder } = options;

  const passages = documents.flatMap((document) => document.passages);
  const vectors = await embedder.embed(passages.map((passage) => passage.content));

  // Give each document the slice of vectors that belongs to its own passages,
  // in order, so a text and its embedding are always written together.
  let vectorIndex = 0;
  const prepared = documents.map((document) => {
    const documentVectors = vectors.slice(
      vectorIndex,
      vectorIndex + document.passages.length,
    );
    vectorIndex += document.passages.length;
    return { document, vectors: documentVectors };
  });

  await withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId }, async (tenant) => {
      for (const item of prepared) {
        await replacePolicyDocument(
          tenant,
          orgId,
          item.document,
          item.vectors,
          embedder.model,
        );
      }
    }),
  );

  return { documents: documents.length, passages: passages.length };
}

/**
 * Embed every product description for one company.
 *
 * `search_sales_policy` reads stored passages; `find_products` reads product
 * descriptions, so the same script loads both. Descriptions are read first,
 * embedded in one batch, then written back with the text they describe. The
 * update re-checks the description, so a change made between the read and the
 * write cannot leave a vector describing older text.
 */
export async function embedCompanyProducts(options: {
  orgId: string;
  connectionString: string;
  embedder: Embedder;
}): Promise<{ products: number }> {
  const { orgId, connectionString, embedder } = options;

  const products = await withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId }, async (tenant) => {
      const { rows } = await tenant.query<{
        productId: string;
        description: string;
      }>(
        `SELECT product_id::text AS "productId", description
           FROM public.products
          WHERE org_id = $1 AND description IS NOT NULL
          ORDER BY product_id`,
        [orgId],
      );
      return rows;
    }),
  );

  if (products.length === 0) return { products: 0 };

  const vectors = await embedder.embed(
    products.map((product) => product.description),
  );

  await withPostgresClient(connectionString, (client) =>
    forTenant(client, { orgId }, async (tenant) => {
      for (const [index, product] of products.entries()) {
        await tenant.query(
          `UPDATE public.products
              SET description_embedding = $3::vector,
                  description_embedding_model = $4
            WHERE org_id = $1
              AND product_id = $2
              AND description = $5`,
          [
            orgId,
            product.productId,
            toVectorLiteral(vectors[index]!),
            embedder.model,
            product.description,
          ],
        );
      }
    }),
  );

  return { products: products.length };
}

export async function createScriptEmbedder(): Promise<{
  embedder: Embedder;
  mode: string;
}> {
  const mode = parseEmbeddingMode(await readLocalVar("EMBEDDINGS_MODE"));
  if (mode === "test") {
    return { embedder: createTestEmbedder(), mode };
  }

  const accountId = await readLocalVar("CLOUDFLARE_ACCOUNT_ID");
  const apiToken = await readLocalVar("WORKERS_AI_API_TOKEN");
  if (!accountId || !apiToken) {
    throw new Error(
      "Set CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .dev.vars " +
        "(or use EMBEDDINGS_MODE=test for an offline run). Do not name the " +
        "token CLOUDFLARE_API_TOKEN: Wrangler reads that name and would use it " +
        "for deploys.",
    );
  }
  return {
    embedder: createWorkersAiRestEmbedder({ accountId, apiToken }),
    mode,
  };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const companies = requestedCompanies(process.argv.slice(2));
  const { embedder, mode } = await createScriptEmbedder();

  for (const company of companies) {
    const config = POLICY_COMPANIES[company];
    const orgId = await readLocalVar(config.orgVariable);
    if (!orgId) {
      throw new Error(
        `Set ${config.orgVariable} to the ${company} company's organization id in .dev.vars.`,
      );
    }

    const documents = await loadPolicyDocuments(company);
    const connectionString = await config.databaseUrl();
    const result = await embedCompanyPolicies({
      orgId,
      connectionString,
      documents,
      embedder,
    });
    const products = await embedCompanyProducts({
      orgId,
      connectionString,
      embedder,
    });

    console.log(
      `${company}: ${orgId} now has ${result.documents} documents and ` +
        `${result.passages} passages, plus ${products.products} product ` +
        `description(s), embedded with ${embedder.model} (${mode}).`,
    );
  }
}
