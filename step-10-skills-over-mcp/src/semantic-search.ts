import type { Client } from "pg";
import {
  EMBEDDING_DIMENSIONS,
  TEST_EMBEDDING_MODEL,
  WORKERS_AI_EMBEDDING_MODEL,
  toVectorLiteral,
} from "./embeddings";

/**
 * Search by meaning, scoped to one company.
 *
 * Every query here runs on the transaction opened by `withTenantDatabase`, so
 * `app.tenant_id` is already set and row-level security is active. The company
 * is passed in from the verified sign-in, never from tool arguments, and each
 * query also filters on `org_id` explicitly. The filter and the policy agree on
 * purpose: the policy is the guarantee if a future query forgets the filter.
 */

/** A policy answer cites at most this many rules. */
export const MAX_POLICY_PASSAGES = 3;

/** Product search returns a short list, never the whole catalog. */
export const DEFAULT_PRODUCT_MATCHES = 5;
export const MAX_PRODUCT_MATCHES = 10;

/**
 * Similarity thresholds, tuned against the retrieval question set.
 *
 * With `bge-m3` on the twelve questions, every expected rule scored 0.7879 or
 * higher in the top three, and the two off-topic questions peaked at 0.4358.
 * 0.6 sits between them with about 0.16 of room on each side: a question worded
 * a little differently still comes back, while "do you repair forklifts?"
 * abstains instead of citing the nearest wrong rule. The offline embedder puts
 * unrelated short texts further apart than `bge-m3` does, so it needs its own
 * value; using one model's threshold for the other's vectors would either hide
 * correct answers or admit wrong ones.
 */
const SIMILARITY_THRESHOLDS: Record<string, number> = {
  [WORKERS_AI_EMBEDDING_MODEL]: 0.6,
  [TEST_EMBEDDING_MODEL]: 0.3,
};

export type PolicyPassageMatch = {
  documentId: string;
  title: string;
  /** 1-based line in the source document, so the citation is checkable. */
  line: number;
  content: string;
  similarity: number;
};

export type ProductMatch = {
  productId: string;
  name: string;
  description: string;
  unitPrice: string;
  similarity: number;
};

/** The lowest similarity a model's results must reach to be returned. */
export function similarityThreshold(model: string): number {
  const threshold = SIMILARITY_THRESHOLDS[model];
  if (threshold === undefined) {
    throw new Error(
      `No similarity threshold is set for embedding model "${model}". Add one before searching with it.`,
    );
  }
  return threshold;
}

/**
 * Round for display, and clamp tiny floating-point overshoot (1.0000000002)
 * back into the range cosine similarity can actually have.
 */
function displaySimilarity(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.max(-1, Math.min(1, value)).toFixed(4));
}

function vectorLiteral(embedding: readonly number[]): string {
  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `A question embedding has ${embedding.length} numbers; the stored vectors have ${EMBEDDING_DIMENSIONS}. Embed the question with the same model as the passages.`,
    );
  }
  return toVectorLiteral(embedding);
}

/**
 * Find the closest policy passages for one company.
 *
 * Only passages from the current embedding model are considered: vectors from
 * two models are not comparable even when both are 1,024 numbers long. A
 * passage below the threshold is dropped here, not returned with a low score,
 * so a model never sees the closest wrong rule and cannot quote it.
 */
export async function searchPolicyPassages(
  client: Client,
  orgId: string,
  questionEmbedding: readonly number[],
  options: { model: string; threshold?: number; limit?: number },
): Promise<PolicyPassageMatch[]> {
  const threshold = options.threshold ?? similarityThreshold(options.model);
  const limit = Math.min(
    Math.max(options.limit ?? MAX_POLICY_PASSAGES, 1),
    MAX_POLICY_PASSAGES,
  );

  const { rows } = await client.query<{
    documentId: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT passage.document_id AS "documentId",
            document.title,
            passage.line,
            passage.content,
            (1 - (passage.embedding <=> $2::vector))::float8 AS similarity
       FROM public.policy_passages AS passage
       JOIN public.policy_documents AS document
         ON document.org_id = passage.org_id
        AND document.document_id = passage.document_id
      WHERE passage.org_id = $1
        AND passage.embedding_model = $3
        AND (1 - (passage.embedding <=> $2::vector)) >= $4
      ORDER BY passage.embedding <=> $2::vector
      LIMIT $5`,
    [orgId, vectorLiteral(questionEmbedding), options.model, threshold, limit],
  );

  return rows.map((row) => ({
    documentId: row.documentId,
    title: row.title,
    line: row.line,
    content: row.content,
    similarity: displaySimilarity(row.similarity),
  }));
}

/**
 * Find products whose description is close in meaning to a query.
 *
 * A product with no description has nothing to compare, so it is skipped. That
 * is deliberate: falling back to the product name would make two different
 * products look equally relevant because they share a word.
 */
export async function findProductsByMeaning(
  client: Client,
  orgId: string,
  queryEmbedding: readonly number[],
  options: { model: string; threshold?: number; limit?: number },
): Promise<ProductMatch[]> {
  const threshold = options.threshold ?? similarityThreshold(options.model);
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_PRODUCT_MATCHES, 1),
    MAX_PRODUCT_MATCHES,
  );

  const { rows } = await client.query<{
    productId: string;
    name: string;
    description: string;
    unitPrice: string;
    similarity: number;
  }>(
    `SELECT product.product_id::text AS "productId",
            product.name,
            product.description,
            product.current_unit_price::text AS "unitPrice",
            (1 - (product.description_embedding <=> $2::vector))::float8 AS similarity
       FROM public.products AS product
      WHERE product.org_id = $1
        AND product.description IS NOT NULL
        AND product.description_embedding IS NOT NULL
        AND product.description_embedding_model = $3
        AND (1 - (product.description_embedding <=> $2::vector)) >= $4
      ORDER BY product.description_embedding <=> $2::vector
      LIMIT $5`,
    [orgId, vectorLiteral(queryEmbedding), options.model, threshold, limit],
  );

  return rows.map((row) => ({
    productId: row.productId,
    name: row.name,
    description: row.description,
    unitPrice: row.unitPrice,
    similarity: displaySimilarity(row.similarity),
  }));
}
