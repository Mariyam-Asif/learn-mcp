import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import {
  TEST_EMBEDDING_MODEL,
  WORKERS_AI_EMBEDDING_MODEL,
} from "../src/embeddings";
import {
  findProductsByMeaning,
  MAX_POLICY_PASSAGES,
  searchPolicyPassages,
  similarityThreshold,
} from "../src/semantic-search";

type RecordedQuery = { text: string; params: unknown[] };

function fakeClient(rows: unknown[]) {
  const calls: RecordedQuery[] = [];
  const client = {
    async query(text: string, params: unknown[]) {
      calls.push({ text, params });
      return { rows };
    },
  } as unknown as Client;
  return { client, calls };
}

describe("the similarity threshold", () => {
  it("has a tuned value for each supported model", () => {
    expect(similarityThreshold(WORKERS_AI_EMBEDDING_MODEL)).toBe(0.6);
    expect(similarityThreshold(TEST_EMBEDDING_MODEL)).toBe(0.3);
    expect(() => similarityThreshold("some-other-model")).toThrow(
      /No similarity threshold/,
    );
  });
});

describe("policy search", () => {
  it("rejects a question embedded with the wrong number of dimensions", async () => {
    const { client, calls } = fakeClient([]);
    await expect(
      searchPolicyPassages(client, "company-a", new Array(1023).fill(0), {
        model: TEST_EMBEDDING_MODEL,
      }),
    ).rejects.toThrow(/1023 numbers.*1024/);
    expect(calls).toHaveLength(0);
  });

  it("reads only the company and model, applies the threshold and caps at three", async () => {
    const { client, calls } = fakeClient([
      {
        documentId: "discounts.md",
        title: "Discounts",
        line: 1,
        content: "New customers may receive up to 15% off.",
        similarity: 0.912345,
      },
    ]);

    const question = new Array<number>(1024).fill(0.1);
    const passages = await searchPolicyPassages(
      client,
      "company-a",
      question,
      { model: TEST_EMBEDDING_MODEL, limit: 50 },
    );

    expect(calls).toHaveLength(1);
    const [{ text, params }] = calls;
    expect(text).toContain("passage.org_id = $1");
    expect(text).toContain("passage.embedding_model = $3");
    expect(text).toContain(">= $4");
    expect(params[0]).toBe("company-a");
    expect(String(params[1]).split(",")).toHaveLength(1024);
    expect(String(params[1]).startsWith("[0.1")).toBe(true);
    expect(params[2]).toBe(TEST_EMBEDDING_MODEL);
    expect(params[3]).toBe(0.3);
    expect(params[4]).toBe(MAX_POLICY_PASSAGES);
    expect(passages).toEqual([
      {
        documentId: "discounts.md",
        title: "Discounts",
        line: 1,
        content: "New customers may receive up to 15% off.",
        similarity: 0.9123,
      },
    ]);
  });

  it("returns an empty list when no row clears the threshold", async () => {
    const { client } = fakeClient([]);
    const passages = await searchPolicyPassages(
      client,
      "company-a",
      new Array<number>(1024).fill(0.1),
      { model: TEST_EMBEDDING_MODEL },
    );
    expect(passages).toEqual([]);
  });
});

describe("product search", () => {
  it("uses a default page of five and never asks for more than ten", async () => {
    const { client, calls } = fakeClient([
      {
        productId: "8",
        name: "Storage Tote 20L",
        description: "A twenty-litre plastic storage tote for organising stock.",
        unitPrice: "18.50",
        similarity: 0.70004,
      },
    ]);

    const products = await findProductsByMeaning(
      client,
      "company-a",
      new Array<number>(1024).fill(0.1),
      { model: TEST_EMBEDDING_MODEL },
    );
    expect(calls[0]?.params[4]).toBe(5);
    expect(products[0]?.similarity).toBe(0.7);

    await findProductsByMeaning(
      client,
      "company-a",
      new Array<number>(1024).fill(0.1),
      { model: TEST_EMBEDDING_MODEL, limit: 100 },
    );
    expect(calls[1]?.params[4]).toBe(10);
  });
});
