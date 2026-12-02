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
  error?: { message: string };
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: StructuredContent;
    isError?: boolean;
  };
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
    new Request("https://learn-mcp-step-02.test/mcp", {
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
              name: "learn-mcp-step-02-test",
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
    expect(textContent(fetched)).toContain(`Retrieved note ${saved.note.id}`);
    expect(textContent(fetched)).not.toContain(content);
    expect(structured<{ note: Note }>(fetched).note).toEqual(saved.note);
  });

  it("returns a schema-shaped empty page with a short text summary", async () => {
    const customerName = `Customer ${crypto.randomUUID()}`;
    const emptyPageResponse = await callTool("list_notes", { customerName });
    const emptyPage = structured<{
      notes: Note[];
      nextCursor: string | null;
      complete: boolean;
    }>(emptyPageResponse);

    expect(emptyPage).toEqual({ notes: [], nextCursor: null, complete: true });
    expect(textContent(emptyPageResponse)).toBe(`Found 0 note(s) for ${customerName}.`);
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
    expect(textContent(firstPageResponse)).toContain(`Found 2 note(s) for ${customerName}.`);
    expect(textContent(firstPageResponse)).toContain("More notes are available on the next page.");
    expect(textContent(firstPageResponse)).not.toContain("First note");
    expect(firstPage.notes).toHaveLength(2);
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
