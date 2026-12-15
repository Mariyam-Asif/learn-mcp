import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import {
  checkedVectors,
  cosineSimilarity,
  createTestEmbedder,
  createWorkersAiEmbedder,
  EMBEDDING_DIMENSIONS,
  embedderFromEnv,
  parseEmbeddingMode,
  toVectorLiteral,
} from "../src/embeddings";

describe("the embedding mode", () => {
  it("defaults to the real model and accepts the offline mode", () => {
    expect(parseEmbeddingMode(undefined)).toBe("workers-ai");
    expect(parseEmbeddingMode("  ")).toBe("workers-ai");
    expect(parseEmbeddingMode("test")).toBe("test");
    expect(() => parseEmbeddingMode("bge")).toThrow(/EMBEDDINGS_MODE/);
  });

  it("refuses the real model when the AI binding is missing", () => {
    expect(() => embedderFromEnv({ EMBEDDINGS_MODE: "workers-ai" })).toThrow(
      /AI binding/,
    );
  });

  it("selects the offline embedder in test mode without a binding", () => {
    const embedder = embedderFromEnv({ EMBEDDINGS_MODE: "test" });
    expect(embedder.model).toBe("test-lexicon-v1");
    expect(embedder.dimensions).toBe(EMBEDDING_DIMENSIONS);
  });
});

describe("the test environment", () => {
  it("selects the offline embedder, so no test reaches Workers AI", () => {
    expect(String(env.EMBEDDINGS_MODE)).toBe("test");
    expect(embedderFromEnv(env).model).toBe("test-lexicon-v1");
  });
});

describe("the 1,024-number guard", () => {
  it("rejects a vector of the wrong size", async () => {
    const embedder = createWorkersAiEmbedder(async (texts) =>
      texts.map(() => new Array(1023).fill(0)),
    );
    await expect(embedder.embed(["one rule"])).rejects.toThrow(
      /1023 numbers.*expected 1024/,
    );
  });

  it("rejects the wrong number of vectors", async () => {
    const embedder = createWorkersAiEmbedder(async () => []);
    await expect(embedder.embed(["one", "two"])).rejects.toThrow(
      /0 embeddings for 2 inputs/,
    );
  });

  it("rejects a vector that contains something other than numbers", () => {
    const invalid = new Array(EMBEDDING_DIMENSIONS).fill(0);
    invalid[10] = Number.NaN;
    expect(() =>
      checkedVectors([invalid], 1, "test-model"),
    ).toThrow(/non-number/);
  });

  it("accepts a correct response unchanged", () => {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.5);
    expect(checkedVectors([vector], 1, "test-model")).toEqual([vector]);
  });
});

describe("the offline embedder", () => {
  it("is deterministic and returns one 1,024-number vector per text", async () => {
    const embedder = createTestEmbedder();
    const [first, second] = await embedder.embed([
      "New customer discount",
      "New customer discount",
    ]);
    expect(first).toEqual(second);
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first!.every((value) => Number.isFinite(value))).toBe(true);
    expect(first!.reduce((sum, value) => sum + value * value, 0)).toBeCloseTo(1, 10);
  });

  it("ranks a matching rule above an unrelated one by meaning", async () => {
    const embedder = createTestEmbedder();
    const [question, discountRule, returnsRule] = await embedder.embed([
      "Can a new customer get a discount?",
      "New customers may receive up to 15% off their first order.",
      "Unopened stock may be returned within 30 days of delivery for a full refund.",
    ]);

    expect(cosineSimilarity(question!, discountRule!)).toBeGreaterThan(
      cosineSimilarity(question!, returnsRule!),
    );
  });

  it("treats a synonym as the same concept", async () => {
    const embedder = createTestEmbedder();
    const [synonym, canonical] = await embedder.embed(["markdown", "discount"]);
    expect(cosineSimilarity(synonym!, canonical!)).toBe(1);
  });

  it("refuses empty text", async () => {
    await expect(createTestEmbedder().embed(["   "])).rejects.toThrow(
      /empty/,
    );
  });
});

describe("vector literals", () => {
  it("writes the form Postgres accepts for a vector value", () => {
    expect(toVectorLiteral([1, -2.5, 0.125])).toBe("[1,-2.5,0.125]");
  });
});
