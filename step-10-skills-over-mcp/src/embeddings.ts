/**
 * Embeddings: one interface, two implementations.
 *
 * The model turns text into a list of numbers placed so that texts with
 * similar meaning land near each other. This server uses `bge-m3` on Workers AI
 * (1,024 numbers per embedding) in production and a deterministic, offline
 * embedder in tests, chosen by `EMBEDDINGS_MODE`.
 *
 * The question and the stored passages must be embedded by the same model, and
 * the same one that produced the stored rows. Two models place meanings in
 * different places, so their numbers are not comparable even when both return
 * 1,024 of them; comparing them would rank passages by nothing at all. That is
 * why every row stores `embedding_model` and a search reads only rows built by
 * the current model.
 */

/** Every supported model must produce exactly this many numbers. */
export const EMBEDDING_DIMENSIONS = 1024;

/** The real model, through the Workers AI binding or its REST API. */
export const WORKERS_AI_EMBEDDING_MODEL = "@cf/baai/bge-m3";

/** The deterministic model used by tests, CI and an offline rehearsal. */
export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";

export type EmbeddingMode = "workers-ai" | "test";

export type Embedder = {
  /** Stored beside every row so a search can reject another model's vectors. */
  model: string;
  dimensions: number;
  embed(texts: readonly string[]): Promise<number[][]>;
};

/** Read the mode, defaulting to the real model outside tests and CI. */
export function parseEmbeddingMode(value: string | undefined): EmbeddingMode {
  const mode = (value ?? "").trim() || "workers-ai";
  if (mode !== "workers-ai" && mode !== "test") {
    throw new Error(
      `EMBEDDINGS_MODE must be "workers-ai" or "test", not "${mode}".`,
    );
  }
  return mode;
}

/** Turn one vector into the text form Postgres accepts for a `vector` value. */
export function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

function assertTexts(texts: readonly string[]): void {
  if (texts.length === 0) {
    throw new Error("Embedding needs at least one piece of text.");
  }
  texts.forEach((text, index) => {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error(`Embedding text ${index} is empty.`);
    }
  });
}

/**
 * Check what a model returned before anything is stored or searched.
 *
 * A missing vector, a short vector or a NaN would otherwise reach the database
 * or a search and fail later with a confusing error, or silently corrupt the
 * ranking. Failing here names the model and the expected size.
 */
export function checkedVectors(
  raw: unknown,
  expectedCount: number,
  model: string,
): number[][] {
  if (!Array.isArray(raw) || raw.length !== expectedCount) {
    const received = Array.isArray(raw) ? raw.length : "no";
    throw new Error(
      `Model ${model} returned ${received} embeddings for ${expectedCount} inputs.`,
    );
  }
  return raw.map((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const received = Array.isArray(vector) ? vector.length : "no";
      throw new Error(
        `Model ${model} returned ${received} numbers for embedding ${index}; expected ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    for (const value of vector) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(
          `Model ${model} returned a non-number in embedding ${index}.`,
        );
      }
    }
    return vector as number[];
  });
}

/** The two output shapes Workers AI uses: binding `{ data }` and REST `{ result: { data } }`. */
export function workersAiVectors(output: unknown): unknown {
  if (output && typeof output === "object") {
    if ("data" in output) return (output as { data: unknown }).data;
    if ("result" in output) {
      const result = (output as { result: unknown }).result;
      if (result && typeof result === "object" && "data" in result) {
        return (result as { data: unknown }).data;
      }
    }
  }
  return output;
}

/** Run a model and guard its output with one implementation. */
export function createWorkersAiEmbedder(
  run: (texts: string[]) => Promise<unknown>,
): Embedder {
  return {
    model: WORKERS_AI_EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    async embed(texts) {
      assertTexts(texts);
      const output = await run([...texts]);
      return checkedVectors(output, texts.length, WORKERS_AI_EMBEDDING_MODEL);
    },
  };
}

/**
 * The REST path, for scripts that run on a laptop. The binding is only
 * available inside a Worker; a Node script calls the same model through the
 * account's REST API with an API token.
 */
export function createWorkersAiRestEmbedder(options: {
  accountId: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
}): Embedder {
  const fetchImpl = options.fetchImpl ?? fetch;
  return createWorkersAiEmbedder(async (texts) => {
    const response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/run/${WORKERS_AI_EMBEDDING_MODEL}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: texts }),
      },
    );
    const payload = (await response.json()) as {
      success?: boolean;
      errors?: Array<{ message?: string }>;
      result?: { data?: unknown };
    };
    if (!response.ok || payload.success === false) {
      const reason =
        payload.errors
          ?.map((error) => error.message)
          .filter(Boolean)
          .join("; ") || `HTTP ${response.status}`;
      throw new Error(`Workers AI embeddings request failed: ${reason}`);
    }
    return payload.result?.data;
  });
}

/**
 * Choose the embedder for a Worker request from its environment.
 *
 * Tests and CI set `EMBEDDINGS_MODE=test`, so no request leaves the Worker and
 * no Cloudflare login is needed. Local demos and production leave it as
 * `workers-ai` and use the AI binding.
 */
export function embedderFromEnv(env: { EMBEDDINGS_MODE?: string; AI?: unknown }): Embedder {
  const mode = parseEmbeddingMode(env.EMBEDDINGS_MODE);
  if (mode === "test") return createTestEmbedder();

  // The generated `Ai` type has overloads for every model; this narrow view is
  // all the embedder needs, so a cast keeps the call sites readable.
  const ai = env.AI as
    | { run(model: string, input: { text: string[] }): Promise<unknown> }
    | undefined;
  if (!ai || typeof ai.run !== "function") {
    throw new Error(
      'EMBEDDINGS_MODE is "workers-ai", but the AI binding is not configured.',
    );
  }
  return createWorkersAiEmbedder(async (texts) =>
    workersAiVectors(await ai.run(WORKERS_AI_EMBEDDING_MODEL, { text: texts })),
  );
}

/**
 * A deterministic stand-in that needs no network, no token and no model.
 *
 * Each word is mapped to a concept (a short synonym map) and hashed into one of
 * 1,024 buckets, then the vector is scaled to length one. Texts that share
 * words or synonyms therefore point in a similar direction. It proves wiring,
 * tenancy and citations; it says nothing about the quality of a real model, so
 * the retrieval question set is also run against `bge-m3`.
 */
export function createTestEmbedder(): Embedder {
  return {
    model: TEST_EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    async embed(texts) {
      assertTexts(texts);
      return texts.map((text) => testVector(text));
    },
  };
}

/** Cosine similarity for already-computed vectors; 1 is the same direction. */
export function cosineSimilarity(
  left: readonly number[],
  right: readonly number[],
): number {
  if (left.length !== right.length) {
    throw new Error("Cosine similarity needs two vectors of the same length.");
  }
  let dot = 0;
  let leftLength = 0;
  let rightLength = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index]! * right[index]!;
    leftLength += left[index]! * left[index]!;
    rightLength += right[index]! * right[index]!;
  }
  if (leftLength === 0 || rightLength === 0) return 0;
  return dot / Math.sqrt(leftLength * rightLength);
}

const STOP_WORDS = new Set([
  "the", "a", "an", "is", "are", "am", "was", "were", "be", "been", "being",
  "do", "does", "did", "we", "our", "us", "i", "you", "your", "it", "its",
  "to", "of", "for", "and", "or", "in", "on", "at", "by", "with", "from",
  "this", "that", "these", "those", "may", "can", "could", "should", "would",
  "will", "shall", "must", "have", "has", "had", "if", "then", "than", "as",
  "what", "which", "who", "how", "when", "where", "why", "any", "all", "not",
  "no", "yes", "get", "got", "up", "out", "over", "under", "about", "into",
  "their", "there", "they", "them", "he", "she", "his", "her", "my", "me",
]);

/**
 * Small synonym groups so a test can show meaning-like matching without a
 * model. The first word is the concept every member maps to.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["discount", "discounts", "markdown", "reduction", "promo", "promotion", "deal", "deals", "off"],
  ["return", "returns", "returned", "refund", "refunds", "exchange"],
  ["credit", "credits", "invoice", "invoices", "payment", "payments", "terms", "net", "overdue", "bill", "billing", "account"],
  ["cold", "chilled", "refrigerated", "refrigeration", "frozen", "freezer", "vaccine", "vaccines", "temperature", "cool"],
  ["storage", "storing", "store", "stored", "warehouse", "warehousing", "tote", "totes", "container", "containers"],
  ["ship", "shipping", "shipment", "shipments", "delivery", "deliveries", "deliver", "dispatch", "carton", "cartons", "box", "boxes", "packing", "packaging"],
  ["customer", "customers", "buyer", "buyers", "client", "clients"],
  ["order", "orders", "purchase", "purchases", "reorder", "reorders"],
  ["approval", "approvals", "approve", "approved", "authorisation", "authorization", "manager", "managers", "supervisor"],
  ["label", "labels", "sticker", "stickers"],
  ["coffee", "espresso", "beans", "bean"],
  ["apple", "apples", "fruit", "produce"],
  ["rice", "basmati", "grain"],
  ["oil", "olive"],
  ["cup", "cups"],
  ["price", "prices", "pricing", "cost", "costs"],
];

const SYNONYMS = new Map<string, string>();
for (const group of SYNONYM_GROUPS) {
  for (const word of group) SYNONYMS.set(word, group[0]!);
}

function testTokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const mapped = words.map((word) => SYNONYMS.get(word) ?? word);
  const meaningful = mapped.filter((word) => !STOP_WORDS.has(word));
  const chosen = meaningful.length > 0 ? meaningful : mapped;
  if (chosen.length === 0) {
    throw new Error("Embedding text must contain at least one word.");
  }
  return chosen;
}

/** FNV-1a, so the same word always lands in the same bucket. */
function hashToken(token: string): number {
  let hash = 2166136261;
  for (let index = 0; index < token.length; index += 1) {
    hash ^= token.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function testVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const token of testTokens(text)) {
    vector[hashToken(token) % EMBEDDING_DIMENSIONS] += 1;
  }

  let length = 0;
  for (const value of vector) length += value * value;
  length = Math.sqrt(length);
  return length === 0 ? vector : vector.map((value) => value / length);
}
