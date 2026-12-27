import type { Client } from "pg";
import { toVectorLiteral } from "./embeddings";
import type { PolicyDocument } from "./policy-documents";

/**
 * Replace one policy document for one company.
 *
 * The caller must already be inside `withTenantDatabase` or `forTenant`, so the
 * company is set for this transaction and row-level security is active. Both
 * the admin tool and `npm run embed` call this function, so a document is
 * always replaced the same way: old passages deleted, the document row
 * upserted, then the new text and embeddings written together. If any insert
 * fails, the transaction rolls back and the previous version survives.
 */
export async function replacePolicyDocument(
  client: Client,
  orgId: string,
  document: PolicyDocument,
  embeddings: readonly number[][],
  model: string,
): Promise<void> {
  if (embeddings.length !== document.passages.length) {
    throw new Error(
      `Received ${embeddings.length} embeddings for ${document.passages.length} passages.`,
    );
  }

  // Delete first so a shorter version cannot leave old rules behind. The new
  // rows go in in the same transaction, so a reader sees the old version or
  // the new one, never a half-replaced document.
  await client.query(
    "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
    [orgId, document.documentId],
  );
  await client.query(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, document_id) DO UPDATE
       SET title = EXCLUDED.title, updated_at = now()`,
    [orgId, document.documentId, document.title],
  );

  for (const [index, passage] of document.passages.entries()) {
    await client.query(
      `INSERT INTO public.policy_passages
         (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [
        orgId,
        document.documentId,
        passage.line,
        passage.content,
        toVectorLiteral(embeddings[index]!),
        model,
      ],
    );
  }
}
