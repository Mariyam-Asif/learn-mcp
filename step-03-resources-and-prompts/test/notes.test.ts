/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

type Note = {
  id: string;
  customerName: string;
  content: string;
  createdAt: string;
};

type StructuredContent = {
  note?: Note;
  notes?: Note[];
  nextCursor?: string | null;
  complete?: boolean;
  noteId?: string;
  customerName?: string;
  deleted?: boolean;
};

type JsonRpcResponse = {
  id: number;
  error?: { code: number; message: string };
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: StructuredContent;
    isError?: boolean;
    resources?: Array<{ uri: string; name: string; mimeType?: string }>;
    resourceTemplates?: Array<{ uriTemplate: string; name: string }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
    prompts?: Array<{ name: string; arguments?: Array<{ name: string; required?: boolean }> }>;
    messages?: Array<{ role: string; content: { type: string; text?: string } }>;
    tools?: Array<{ name: string }>;
  };
};

type SubscriptionReader = {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  abort: AbortController;
  decoder: TextDecoder;
  bufferedText: string;
};

let nextRequestId = 1;

async function readJsonRpcResponse(response: Response): Promise<JsonRpcResponse> {
  const responseText = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const jsonText = contentType.includes("text/event-stream")
    ? responseText
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
        .trim()
    : responseText;

  if (!jsonText) {
    throw new Error("MCP server returned no JSON-RPC response.");
  }

  return JSON.parse(jsonText) as JsonRpcResponse;
}

async function callTool(
  name: string,
  args: Record<string, string | number>,
): Promise<JsonRpcResponse> {
  const id = nextRequestId++;
  const response = await exports.default.fetch(
    new Request("https://learn-mcp-step-03.test/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "learn-mcp-step-03-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );

  return readJsonRpcResponse(response);
}

async function callMcp(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  const id = nextRequestId++;
  const name = typeof params.name === "string" ? params.name : typeof params.uri === "string" ? params.uri : undefined;
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  });
  if (name) headers.set("mcp-name", name);

  const response = await exports.default.fetch(
    new Request("https://learn-mcp-step-03.test/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "learn-mcp-step-03-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );

  return readJsonRpcResponse(response);
}

async function openResourceListSubscription(): Promise<SubscriptionReader> {
  const abort = new AbortController();
  const id = `resource-list-${nextRequestId++}`;
  const response = await exports.default.fetch(
    new Request("https://learn-mcp-step-03.test/mcp", {
      method: "POST",
      signal: abort.signal,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "subscriptions/listen",
        params: {
          notifications: { resourcesListChanged: true },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "learn-mcp-step-03-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );

  expect(response.headers.get("content-type")).toContain("text/event-stream");
  if (!response.body) throw new Error("The resource notification stream had no response body.");

  const subscription = {
    reader: response.body.getReader(),
    abort,
    decoder: new TextDecoder(),
    bufferedText: "",
  };
  await nextSubscriptionMessage(subscription, "notifications/subscriptions/acknowledged");
  return subscription;
}

async function nextSubscriptionMessage(
  subscription: SubscriptionReader,
  method: string,
): Promise<{ method: string; params?: Record<string, unknown> }> {
  while (true) {
    const frameEnd = subscription.bufferedText.indexOf("\n\n");
    if (frameEnd !== -1) {
      const frame = subscription.bufferedText.slice(0, frameEnd);
      subscription.bufferedText = subscription.bufferedText.slice(frameEnd + 2);
      const data = frame
        .split(/\r?\n/)
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
        .trim();
      if (!data) continue;

      const message = JSON.parse(data) as { method?: string; params?: Record<string, unknown> };
      if (message.method === method) return { method, params: message.params };
      continue;
    }

    const { done, value } = await subscription.reader.read();
    if (done) throw new Error(`The resource notification stream ended before ${method}.`);
    subscription.bufferedText += subscription.decoder.decode(value, { stream: true });
  }
}

function structured<T>(response: JsonRpcResponse): T {
  const content = response.result?.structuredContent;
  if (!content) {
    throw new Error(response.error?.message ?? "Tool response did not include structured content.");
  }

  return content as T;
}

function textContent(response: JsonRpcResponse): string {
  return (
    response.result?.content
      ?.filter((item) => item.type === "text")
      .map((item) => item.text ?? "")
      .join("\n") ?? ""
  );
}

function expectToolError(response: JsonRpcResponse, message: string): void {
  expect(response.error).toBeUndefined();
  expect(response.result?.isError).toBe(true);
  expect(response.result?.structuredContent).toBeUndefined();
  expect(textContent(response)).toContain(message);
}

describe("Stockroom customer notes tools", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates a note and retrieves it on a separate request", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const content = "Asked for a quote on 12 cases of sparkling water.";
    const created = await callTool("create_note", { customerName, content });

    expect(created.error).toBeUndefined();
    expect(created.result?.isError).not.toBe(true);
    expect(textContent(created)).toContain("Created note");
    expect(textContent(created)).not.toContain(content);
    const saved = structured<{ note: Note }>(created);
    expect(saved.note).toMatchObject({ customerName, content });
    expect(saved.note.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    const fetched = await callTool("get_note", { customerName, noteId: saved.note.id });
    expect(fetched.error).toBeUndefined();
    const fetchedText = textContent(fetched);
    expect(fetchedText).toContain(`Retrieved note ${saved.note.id}`);
    expect(fetchedText).toContain(`Note ID: ${saved.note.id}`);
    expect(fetchedText).toContain(`Customer: ${customerName}`);
    expect(fetchedText).toContain(`Created: ${saved.note.createdAt}`);
    expect(fetchedText).toContain(content);
    const fetchedStructured = structured<{ note: Note }>(fetched);
    expect(fetchedStructured.note).toEqual(saved.note);
    expect(fetchedText).toContain(fetchedStructured.note.content);
  });

  it("returns a schema-shaped empty page with text pagination details", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const emptyPageResponse = await callTool("list_notes", { customerName });
    const emptyPage = structured<{
      notes: Note[];
      nextCursor: string | null;
      complete: boolean;
    }>(emptyPageResponse);

    expect(emptyPage).toEqual({ notes: [], nextCursor: null, complete: true });
    expect(textContent(emptyPageResponse)).toBe(
      `Found 0 note(s) for ${customerName}. Pagination: complete; no next page.`,
    );
  });

  it("returns a tool error when listing notes fails", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    vi.spyOn(env.NOTES, "list").mockRejectedValueOnce(new Error("private storage detail"));

    const response = await callTool("list_notes", { customerName });

    expectToolError(response, "Could not retrieve this customer's notes right now");
    expect(textContent(response)).not.toContain("private storage detail");
  });

  it("returns a not-found tool error for a note that does not exist", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const noteId = crypto.randomUUID();
    const response = await callTool("get_note", {
      customerName,
      noteId,
    });

    expectToolError(response, "not found");
    expect(textContent(response)).toContain("Use list_notes");
    expect(textContent(response)).not.toContain(customerName);
    expect(textContent(response)).not.toContain(noteId);
  });

  it("returns a not-found tool error when deleting a note that does not exist", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const noteId = crypto.randomUUID();
    const response = await callTool("delete_note", {
      customerName,
      noteId,
    });

    expectToolError(response, "not found");
    expect(textContent(response)).toContain("Use list_notes");
    expect(textContent(response)).not.toContain(customerName);
    expect(textContent(response)).not.toContain(noteId);
  });

  it("lets the MCP SDK reject invalid tool input as a JSON-RPC parameter error", async () => {
    const save = vi.spyOn(env.NOTES, "put");
    const response = await callTool("create_note", { customerName: "  ", content: "  " });
    const validationMessage = response.error?.message ?? textContent(response);

    expect(validationMessage).toContain("Input validation error");
    expect(validationMessage).toContain("Enter a customer name");
    expect(response.result?.structuredContent).toBeUndefined();
    if (response.error) {
      expect(response.result).toBeUndefined();
    } else {
      expect(response.result?.isError).toBe(true);
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("returns a tool error when note retrieval fails", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    vi.spyOn(env.NOTES, "get").mockRejectedValueOnce(new Error("private storage detail"));

    const response = await callTool("get_note", {
      customerName,
      noteId: crypto.randomUUID(),
    });

    expectToolError(response, "Could not retrieve this note right now");
    expect(textContent(response)).not.toContain("private storage detail");
  });

  it("returns a tool error when saving a note fails", async () => {
    vi.spyOn(env.NOTES, "put").mockRejectedValueOnce(new Error("private storage detail"));

    const response = await callTool("create_note", {
      customerName: `Customer ${crypto.randomUUID()}`,
      content: "A note that cannot be saved in this test.",
    });

    expectToolError(response, "Could not save the note right now");
    expect(textContent(response)).toContain("Check list_notes before retrying");
    expect(textContent(response)).not.toContain("private storage detail");
  });

  it("returns a tool error when deleting a note fails", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const created = await callTool("create_note", { customerName, content: "Keep this note." });
    const saved = structured<{ note: Note }>(created);
    vi.spyOn(env.NOTES, "delete").mockRejectedValueOnce(new Error("private storage detail"));

    const response = await callTool("delete_note", { customerName, noteId: saved.note.id });

    expectToolError(response, "Could not confirm whether the note was deleted");
    expect(textContent(response)).toContain("Use get_note to check its current status");
    expect(textContent(response)).not.toContain("private storage detail");

    vi.restoreAllMocks();
    const stillThere = await callTool("get_note", { customerName, noteId: saved.note.id });
    expect(structured<{ note: Note }>(stillThere).note).toEqual(saved.note);
  });

  it("paginates notes and keeps each customer's list separate", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const otherCustomer = `Customer ${crypto.randomUUID()}`;

    for (const content of ["First note", "Second note", "Third note"]) {
      const created = await callTool("create_note", { customerName, content });
      expect(created.result?.isError).not.toBe(true);
    }
    await callTool("create_note", { customerName: otherCustomer, content: "Private to another customer" });

    const firstPageResponse = await callTool("list_notes", { customerName, limit: 2 });
    const firstPage = structured<{ notes: Note[]; nextCursor: string | null; complete: boolean }>(
      firstPageResponse,
    );
    const firstPageText = textContent(firstPageResponse);
    expect(firstPageText).toContain(`Found 2 note(s) for ${customerName}.`);
    expect(firstPageText).toContain("Pagination: more notes are available.");
    expect(firstPageText).toContain(`Next cursor: ${firstPage.nextCursor}.`);
    expect(firstPage.notes).toHaveLength(2);
    for (const note of firstPage.notes) {
      expect(firstPageText).toContain(`Note ID: ${note.id}`);
      expect(firstPageText).toContain(`Customer: ${note.customerName}`);
      expect(firstPageText).toContain(`Created: ${note.createdAt}`);
      expect(firstPageText).toContain(note.content);
    }
    expect(firstPage.complete).toBe(false);
    expect(firstPage.nextCursor).toBeTruthy();

    const secondPageResponse = await callTool("list_notes", {
      customerName,
      limit: 2,
      cursor: firstPage.nextCursor ?? "",
    });
    const secondPage = structured<{ notes: Note[]; nextCursor: string | null; complete: boolean }>(
      secondPageResponse,
    );
    expect(secondPage.notes).toHaveLength(1);
    expect(secondPage.complete).toBe(true);
    const secondPageText = textContent(secondPageResponse);
    expect(secondPageText).toContain("Pagination: complete; no next page.");
    for (const note of secondPage.notes) {
      expect(secondPageText).toContain(`Note ID: ${note.id}`);
      expect(secondPageText).toContain(`Customer: ${note.customerName}`);
      expect(secondPageText).toContain(`Created: ${note.createdAt}`);
      expect(secondPageText).toContain(note.content);
    }
    expect([...firstPage.notes, ...secondPage.notes].every((note) => note.customerName === customerName)).toBe(true);

    const otherCustomerPage = await callTool("list_notes", { customerName: otherCustomer });
    const otherCustomerNotes = structured<{ notes: Note[] }>(otherCustomerPage);
    expect(otherCustomerNotes.notes).toHaveLength(1);
    expect(otherCustomerNotes.notes[0]?.content).toBe("Private to another customer");
  });

  it("deletes a note and gives a useful error when it is no longer present", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const created = await callTool("create_note", { customerName, content: "Remove this note." });
    const saved = structured<{ note: Note }>(created);

    const deleted = await callTool("delete_note", { customerName, noteId: saved.note.id });
    expect(deleted.error).toBeUndefined();
    expect(structured<{ noteId: string; customerName: string; deleted: boolean }>(deleted)).toEqual({
      noteId: saved.note.id,
      customerName,
      deleted: true,
    });
    expect(textContent(deleted)).toContain(`Deleted note ${saved.note.id} for ${customerName}.`);

    const missing = await callTool("get_note", { customerName, noteId: saved.note.id });
    expect(missing.result?.isError).toBe(true);
    expect(missing.result?.content?.[0]?.text).toContain("not found");
  });
});

describe("Stockroom note resources and prompts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists notes from all customer partitions as note resources", async () => {
    const first = structured<{ note: Note }>(
      await callTool("create_note", {
        customerName: `Customer ${crypto.randomUUID()}`,
        content: "Fictional note for the resource list.",
      }),
    );
    const second = structured<{ note: Note }>(
      await callTool("create_note", {
        customerName: `Customer ${crypto.randomUUID()}`,
        content: "Another fictional note for the resource list.",
      }),
    );

    const response = await callMcp("resources/list");
    const uris = response.result?.resources?.map((resource) => resource.uri) ?? [];

    expect(response.error).toBeUndefined();
    expect(uris).toContain(`note://${first.note.id}`);
    expect(uris).toContain(`note://${second.note.id}`);
    expect(response.result?.resources?.every((resource) => resource.mimeType === "text/plain")).toBe(true);
    expect(response.result?.resources?.every((resource) => !resource.name.includes(first.note.customerName))).toBe(true);
  });

  it("reads note text and reports missing or malformed note IDs", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const content = "Fictional note text available as a resource.";
    const saved = structured<{ note: Note }>(await callTool("create_note", { customerName, content }));

    const read = await callMcp("resources/read", { uri: `note://${saved.note.id}` });
    expect(read.error).toBeUndefined();
    expect(read.result?.contents).toEqual([
      {
        uri: `note://${saved.note.id}`,
        mimeType: "text/plain",
        text: `Customer: ${customerName}\nCreated: ${saved.note.createdAt}\n\n${content}`,
      },
    ]);

    const missing = await callMcp("resources/read", { uri: `note://${crypto.randomUUID()}` });
    expect(missing.error?.code).toBe(-32602);
    expect(missing.error?.message).toContain("Note not found");

    const malformed = await callMcp("resources/read", { uri: "note://not-a-uuid" });
    expect(malformed.error?.code).toBe(-32602);
  });

  it("advertises the note URI template separately from its concrete resources", async () => {
    const saved = structured<{ note: Note }>(
      await callTool("create_note", {
        customerName: `Customer ${crypto.randomUUID()}`,
        content: "Fictional template test note.",
      }),
    );

    const templates = await callMcp("resources/templates/list");
    const resources = await callMcp("resources/list");

    expect(templates.result?.resourceTemplates).toEqual([
      expect.objectContaining({ uriTemplate: "note://{id}", name: "customer-note" }),
    ]);
    expect(resources.result?.resources?.map((resource) => resource.uri)).toContain(`note://${saved.note.id}`);
  });

  it("lists and retrieves summarize_notes with and without its optional topic hint", async () => {
    const listed = await callMcp("prompts/list");
    expect(listed.result?.prompts).toContainEqual(
      expect.objectContaining({
        name: "summarize_notes",
        arguments: [expect.objectContaining({ name: "tag", required: false })],
      }),
    );

    const withoutTag = await callMcp("prompts/get", { name: "summarize_notes", arguments: {} });
    const withoutTagText = withoutTag.result?.messages?.[0]?.content.text ?? "";
    expect(withoutTag.error).toBeUndefined();
    expect(withoutTagText).toContain("Use note resources already attached by the host");
    expect(withoutTagText).toContain("No topic hint was supplied.");
    expect(withoutTagText).toContain("list_notes");
    expect(withoutTagText).toContain("get_note");

    const withTag = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "quote follow-up" },
    });
    expect(withTag.error).toBeUndefined();
    expect(withTag.result?.messages?.[0]?.content.text).toContain('Use "quote follow-up" as a topic hint');
    expect(withTag.result?.messages?.[0]?.content.text).toContain("not a stored tag filter");
  });

  it("acknowledges a resource-list subscription and allows it to close", async () => {
    const subscription = await openResourceListSubscription();
    subscription.abort.abort();
    await subscription.reader.cancel().catch(() => undefined);
  });

  it("runs the per-request notification call after create and reflects the note in a refreshed resource list", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const createdResponse = await callTool("create_note", {
      customerName,
      content: "Fictional notification test note.",
    });

    // The notification call runs inside the tool's success path. If it throws,
    // the tool returns an error instead of a successful result.
    const created = structured<{ note: Note }>(createdResponse);
    expect(createdResponse.result?.isError).not.toBe(true);

    const createdResources = await callMcp("resources/list");
    expect(createdResources.result?.resources?.map((resource) => resource.uri)).toContain(
      `note://${created.note.id}`,
    );

    const deletedResponse = await callTool("delete_note", {
      customerName,
      noteId: created.note.id,
    });
    expect(deletedResponse.error).toBeUndefined();
    expect(deletedResponse.result?.isError).not.toBe(true);
    expect(structured<{ deleted: boolean }>(deletedResponse).deleted).toBe(true);

    const deletedResources = await callMcp("resources/list");
    expect(deletedResources.result?.resources?.map((resource) => resource.uri)).not.toContain(
      `note://${created.note.id}`,
    );
  });

  it("keeps the four original tools in the model-controlled tool list", async () => {
    const response = await callMcp("tools/list");
    expect(response.result?.tools?.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);
  });
});
