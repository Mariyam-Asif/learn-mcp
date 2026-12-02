import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const customerNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a customer name.")
  .max(100, "Customer names can be at most 100 characters.")
  .describe("The customer's name. The same name, ignoring capitalization, opens the same notes.");

const noteContentSchema = z
  .string()
  .min(1, "Note content cannot be empty.")
  .max(5000, "Note content can be at most 5,000 characters.")
  .refine((content) => content.trim().length > 0, "Note content cannot contain only whitespace.")
  .describe("The note text to save. Keep it under 5,000 characters.");

const noteIdSchema = z
  .string()
  .uuid()
  .describe("The UUID returned when the note was created.");

const noteSchema = z.object({
  id: z.string().uuid(),
  customerName: z.string(),
  content: z.string(),
  createdAt: z.string().datetime(),
});

const notePageSchema = z.object({
  notes: z.array(noteSchema),
  nextCursor: z.string().nullable(),
  complete: z.boolean(),
});

const savedNoteSchema = z.object({ note: noteSchema });

const deletedNoteSchema = z.object({
  noteId: z.string().uuid(),
  customerName: z.string(),
  deleted: z.literal(true),
});

type Note = z.infer<typeof noteSchema>;

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

async function customerPrefix(customerName: string): Promise<string> {
  // Hash the normalized name so keys stay short and do not expose names in KV listings.
  const normalizedName = customerName.normalize("NFKC").toLowerCase();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalizedName));
  const customerHash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return `stockroom:notes:v1:${customerHash}:`;
}

function noteKey(prefix: string, id: string): string {
  return `${prefix}${id}`;
}

async function readStoredNote(
  namespace: KVNamespace,
  key: string,
): Promise<{ note: Note | null; invalid: boolean }> {
  const storedValue: unknown = await namespace.get(key, "json");
  if (storedValue === null) {
    return { note: null, invalid: false };
  }

  const parsed = noteSchema.safeParse(storedValue);
  return parsed.success
    ? { note: parsed.data, invalid: false }
    : { note: null, invalid: true };
}

function createServer(env: Env): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List customer notes",
      description:
        "List saved notes for one Stockroom customer. Use this to review that customer's notes or find a note before retrieving or deleting it. Provide the customer name and, for another page, the cursor returned by the previous call. Returns note IDs, content, creation times, and a next-page cursor. KV changes can take up to 60 seconds to appear everywhere, so a just-created or just-deleted note may not immediately appear in every location.",
      inputSchema: {
        customerName: customerNameSchema,
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .min(1)
          .max(2048)
          .optional()
          .describe("The opaque nextCursor returned by the previous list_notes call."),
      },
      outputSchema: notePageSchema,
      annotations: { title: "List customer notes", readOnlyHint: true },
    },
    async ({ customerName, limit, cursor }) => {
      try {
        const prefix = await customerPrefix(customerName);
        const page = await env.NOTES.list({
          prefix,
          limit,
          ...(cursor ? { cursor } : {}),
        });

        const storedNotes = await Promise.all(
          page.keys.map((key) => readStoredNote(env.NOTES, key.name)),
        );
        const invalidIndex = storedNotes.findIndex((item) => item.invalid);
        if (invalidIndex !== -1) {
          return toolError(
            "A note in this page could not be read. No notes were changed. Try another page, or contact support if the problem continues.",
          );
        }

        const notes = storedNotes.flatMap((item) => (item.note ? [item.note] : []));
        const result = {
          notes,
          nextCursor: page.list_complete ? null : page.cursor,
          complete: page.list_complete,
        };

        return {
          content: [
            {
              type: "text",
              text: `Found ${notes.length} note(s) for ${customerName}.${result.complete ? "" : " More notes are available on the next page."}`,
            },
          ],
          structuredContent: result,
        };
      } catch {
        return toolError(
          "Could not retrieve this customer's notes right now. The problem may be temporary; retry shortly. If it continues, contact support.",
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a customer note",
      description:
        "Retrieve one saved Stockroom note by its UUID and customer name. Use this when you already have a note ID, such as one returned by list_notes or create_note. Returns the note's ID, customer name, content, and creation time. If a note was just created elsewhere, KV may take up to 60 seconds to make it visible here.",
      inputSchema: {
        customerName: customerNameSchema,
        noteId: noteIdSchema,
      },
      outputSchema: savedNoteSchema,
      annotations: { title: "Get a customer note", readOnlyHint: true },
    },
    async ({ customerName, noteId }) => {
      try {
        const prefix = await customerPrefix(customerName);
        const stored = await readStoredNote(env.NOTES, noteKey(prefix, noteId));

        if (stored.invalid) {
          return toolError("This note could not be read. No data was changed. Contact support if the problem continues.");
        }
        if (!stored.note) {
          return toolError(
            "Note not found. Use list_notes to find available notes for this customer. If it was created very recently, wait up to 60 seconds and try again.",
          );
        }

        return {
          content: [
            {
              type: "text",
              text: `Retrieved note ${stored.note.id} for ${stored.note.customerName}.`,
            },
          ],
          structuredContent: { note: stored.note },
        };
      } catch {
        return toolError(
          "Could not retrieve this note right now. The problem may be temporary; retry shortly. If it continues, contact support.",
        );
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a customer note",
      description:
        "Save a new note for a Stockroom customer. Use this when the user asks to record customer information for later. Provide the customer's name and note text; the tool creates a unique UUID and timestamp. Returns the saved note. KV updates can take up to 60 seconds to appear in other locations.",
      inputSchema: {
        customerName: customerNameSchema,
        content: noteContentSchema,
      },
      outputSchema: savedNoteSchema,
      annotations: { title: "Create a customer note", readOnlyHint: false, destructiveHint: false },
    },
    async ({ customerName, content }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        customerName,
        content,
        createdAt: new Date().toISOString(),
      };

      try {
        const prefix = await customerPrefix(customerName);
        await env.NOTES.put(noteKey(prefix, note.id), JSON.stringify(note));

        return {
          content: [
            {
              type: "text",
              text: `Created note ${note.id} for ${customerName}. It may take up to 60 seconds to appear in other locations.`,
            },
          ],
          structuredContent: { note },
        };
      } catch {
        return toolError(
          "Could not save the note right now. Check list_notes before retrying in case the write completed despite the error.",
        );
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a customer note",
      description:
        "Permanently delete one Stockroom customer note using its UUID and customer name. Use only when the user asks to remove that specific note. This changes stored data and cannot be undone. Returns the deleted note ID and customer name. KV deletions can take up to 60 seconds to appear in other locations.",
      inputSchema: {
        customerName: customerNameSchema,
        noteId: noteIdSchema,
      },
      outputSchema: deletedNoteSchema,
      annotations: { title: "Delete a customer note", readOnlyHint: false, destructiveHint: true },
    },
    async ({ customerName, noteId }) => {
      try {
        const prefix = await customerPrefix(customerName);
        const key = noteKey(prefix, noteId);
        const stored = await readStoredNote(env.NOTES, key);

        if (stored.invalid) {
          return toolError("This note could not be read, so it was not deleted. Contact support if the problem continues.");
        }
        if (!stored.note) {
          return toolError(
            "Note not found. Use list_notes to find available notes for this customer. If it was created very recently, wait up to 60 seconds and try again.",
          );
        }

        await env.NOTES.delete(key);
        const result = { noteId, customerName: stored.note.customerName, deleted: true as const };

        return {
          content: [
            {
              type: "text",
              text: `Deleted note ${noteId} for ${stored.note.customerName}. The deletion may take up to 60 seconds to appear in other locations.`,
            },
          ],
          structuredContent: result,
        };
      } catch {
        return toolError(
          "Could not confirm whether the note was deleted. Use get_note to check its current status, then retry only if the note is still present.",
        );
      }
    },
  );

  return server;
}

export default {
  fetch(request, env, ctx) {
    // The MCP SDK tool context does not expose Worker bindings, so close over this request's env.
    const handler = createMcpHandler(() => createServer(env), { route: "/mcp" });
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
