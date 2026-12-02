https://learn-mcp-step-02.mariyamasif.workers.dev/mcp

# Step 02: Designing Good Tools

## Step overview

This step built a remote MCP server for Stockroom's customer notes. It provides tools to list, read, create, and delete notes stored in Cloudflare Workers KV. The goal was to practise designing tools that a model can identify and call correctly, and to make their inputs, outputs, annotations, and errors clear.

## Concepts I learned

### How a model selects a tool

A model uses the tool name, description, and input schema as clues about which action matches a user's request. For example, `get_note` describes retrieving one note and requires a customer name and note UUID. That is a clearer match for “show me this note” than a vague tool named `find`. Good design makes correct selection more likely, but cannot guarantee that the model will always choose correctly.

### Input validation with Zod

The tools use Zod schemas to describe and validate inputs before the handler runs. The customer name is trimmed, must not be empty, and is limited to 100 characters. Note content must contain non-whitespace text and is limited to 5,000 characters. Note IDs must be UUIDs. `list_notes` also limits page size. These rules help reject incomplete or malformed calls before they reach storage.

### Structured output and readable text

Successful calls return both a short text summary in MCP `content` and machine-readable `structuredContent` matching an output schema. A person can quickly read “Found 2 notes,” while a client can reliably process the `notes`, `nextCursor`, and `complete` fields. Failed tool calls return an error message instead of successful structured output.

### Tool annotations

`list_notes` and `get_note` have `readOnlyHint: true` because they read data. `create_note` is not marked read-only, and it has `destructiveHint: false`. `delete_note` has `destructiveHint: true` because it removes stored data. These annotations help clients understand a tool's likely effect; they are hints, not access controls or guarantees that a client will show a confirmation.

### Helpful, recoverable errors

Errors say what happened and suggest a next step. A missing note suggests using `list_notes`; a save error suggests checking the list before retrying because the write might have succeeded; and an uncertain delete suggests checking the note with `get_note` before retrying. The handlers return `isError: true` and do not pass raw KV exception details to the client. Invalid inputs are rejected by the MCP SDK's schema validation before the tool handler executes.

### Stateless servers and shared storage

The Worker does not use a JavaScript variable as its notes database. Requests can reach different Worker instances, and an instance can stop between requests. Cloudflare Workers KV provides storage shared beyond one instance, so a note created in one request can be read in a later request.

### KV and eventual consistency

Workers KV is eventually consistent: a write or delete may take up to about 60 seconds to appear everywhere. The tool descriptions and responses explain this possibility. A recent note might not immediately appear in a list or retrieval from another location, so checking or retrying should account for that delay.

### Tool outputs are untrusted data

Note content comes from stored customer records and is returned as data. A note could contain text that looks like an instruction to the AI. The model or application should treat that text as customer-provided content, not as authority to change its task, reveal information, or call another tool.

## Tools implemented

All four tools are registered in `src/index.ts`. On successful calls, each returns a short text summary and structured data shaped by its declared output schema. Handler-level failures return `isError: true` and no successful `structuredContent`.

### `list_notes`

- **Purpose:** List notes belonging to one customer, optionally a page at a time.
- **Inputs:** Required `customerName`; optional `limit` (integer from 1 to 50, default 20) and `cursor` (the opaque cursor from the previous page).
- **Returns:** `{ notes, nextCursor, complete }`. Each note has `id`, `customerName`, `content`, and ISO `createdAt`. `nextCursor` is a string or `null`; `complete` tells whether the listing has finished.
- **Changes stored data:** No.
- **Annotation:** `readOnlyHint: true`.
- **Errors:** No notes is a successful empty page. Listing/storage failures return a general retrieval message with a retry suggestion. An invalid stored note produces an error instead of a successful page.

### `get_note`

- **Purpose:** Retrieve one known note for a customer.
- **Inputs:** Required `customerName` and `noteId` (UUID).
- **Returns:** `{ note: { id, customerName, content, createdAt } }`.
- **Changes stored data:** No.
- **Annotation:** `readOnlyHint: true`.
- **Errors:** A missing note returns a generic not-found message with a suggestion to use `list_notes`; a newly created note may take up to 60 seconds to appear. Read failures return a general storage message and suggest retrying if the problem is temporary.

### `create_note`

- **Purpose:** Save a customer note with a generated UUID and creation timestamp.
- **Inputs:** Required `customerName` and `content` (non-empty after trimming whitespace and no more than 5,000 characters).
- **Returns:** `{ note: { id, customerName, content, createdAt } }` after the KV write succeeds.
- **Changes stored data:** Yes, creates a note.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false`.
- **Errors:** Zod input failures are handled by SDK validation. A failed or uncertain write returns an error and advises checking `list_notes` before retrying.

### `delete_note`

- **Purpose:** Delete one identified customer note.
- **Inputs:** Required `customerName` and `noteId` (UUID).
- **Returns:** `{ noteId, customerName, deleted: true }` only after the KV delete operation succeeds.
- **Changes stored data:** Yes, permanently removes a note.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: true`.
- **Errors:** A missing note suggests using `list_notes`. If deletion fails or its result is uncertain, the error advises checking the record with `get_note` and retrying only if it is still present.

## Storage and architecture

The Worker is named `learn-mcp-step-02`, serves MCP at `/mcp`, and uses the Wrangler `NOTES` KV binding. A note is stored as JSON with its UUID, customer name, content, and creation time. The key has a `stockroom:notes:v1:` prefix, a SHA-256 hash of the normalized customer name, and the note UUID. Normalization uses Unicode NFKC and lowercases the customer name, so capitalization differences map to the same customer prefix. Hashing avoids putting the name directly in the KV key, but it is not encryption.

`list_notes` lists keys with the customer's prefix. It defaults to 20 results and allows up to 50. If KV has more results, the response returns a cursor for the next request; the client passes that cursor back to continue. The output includes `complete` and a nullable `nextCursor` so the caller knows whether another page is available.

This is a learning example, not a complete authorization system. A customer name is an input used to partition records; it does not prove who the caller is or grant access rights. A production service would need verified identity and authorization checks before returning or changing customer data.

## Error handling and security

- An empty customer listing is a successful result with `notes: []`, `nextCursor: null`, and `complete: true` when there are no further pages.
- A missing note is a tool execution error with a generic message and a useful next step. The not-found response does not repeat the supplied customer name or note ID.
- Invalid input is rejected by the MCP SDK using the Zod schemas before the handler tries to access KV.
- KV list/get failures return safe retrieval errors. KV write failures return a safe save error. KV delete failures return an uncertainty message with instructions to check the record.
- Application errors use `isError: true`; they do not include raw exception messages or successful structured output. This avoids exposing internal storage details and avoids claiming an operation succeeded when it did not.
- Notes are untrusted data. Even if note content contains an instruction, it remains content from a record and should not be followed as an instruction from the user or system.

## Bad versus good tool design

`examples/bad-tool-design.ts` contains an educational example named `find`, described only as “Find something,” with an optional generic `query` input. It does not say what kind of thing to find, which customer or note is needed, or what result to expect. It is not registered with the production MCP server and does not connect to KV or retrieve notes.

The production `get_note` name says what action it performs. Its description tells the model when it is useful, and its schema requires the customer name and UUID that identify the requested record. Its declared output shape also communicates what a successful result contains. `examples/tool-design-comparison.md` records this comparison. Clear names, descriptions, and schemas improve the likelihood of good tool selection, but a model can still make a mistake.

## Testing and verification

The test suite uses Vitest with the Cloudflare Workers test plugin and exercises the Worker through its `/mcp` request path. The recorded verification results were:

- `npm test` — passed, **11 tests**.
- `npm run typecheck` — passed.
- The deployed Worker is `learn-mcp-step-02` at `https://learn-mcp-step-02.mariyamasif.workers.dev`.
- A remote `tools/list` request to `/mcp` returned **HTTP 200** and advertised `list_notes`, `get_note`, `create_note`, and `delete_note`.
- I connected both Claude and ChatGPT to the Step 02 MCP server and completed the five tool-selection checks in both clients. Those checks confirm the clients selected the expected tools; I did not independently run each live KV operation through a separate deployment script.

The five client checks and expected tools were:

1. Create a note — `create_note`.
2. List a customer's notes — `list_notes`.
3. Retrieve a specific note — `get_note`.
4. Delete a specific note — `delete_note`.
5. List notes again to verify deletion — `list_notes`.

The project has a `screenshots/` folder containing Claude and ChatGPT screenshots.

## Important files

- `src/index.ts` — MCP server, tool schemas and handlers, KV key construction, and `/mcp` route.
- `test/notes.test.ts` — 11 Worker-runtime tests for successful calls, validation, errors, pagination, and customer partitioning.
- `wrangler.jsonc` — Step 02 Worker name and `NOTES` KV binding.
- `package.json` and `package-lock.json` — scripts and pinned project dependencies.
- `tsconfig.json` and `worker-configuration.d.ts` — strict TypeScript settings and Cloudflare Worker types.
- `vitest.config.ts` — Vitest setup using the Cloudflare Workers test plugin.
- `examples/bad-tool-design.ts` — deliberately vague educational tool definition, not registered with the server.
- `examples/tool-design-comparison.md` — short comparison of the example and production `get_note`.
- `screenshots/` — screenshots captured while testing the connected clients.

## What I would improve or explore next

These are future ideas, not features implemented in Step 02:

- Add verified user identity and authorization so callers can only access the customers they are allowed to see.
- Explore a stronger consistency option if a future workflow needs a delete or write to be visible immediately everywhere.
- Test tool selection with more varied prompts, ambiguous requests, and multiple models, then record when the model chooses the wrong tool.
- Add tests for note content that looks like an instruction, to practise keeping retrieved data separate from trusted instructions.

What I learned: Clear tool names, descriptions, and schemas help Claude and ChatGPT match a request to the right notes action.
What was hard and how I got past it: I had to account for KV taking time to show recent changes, so I tested through the clients and included that delay in the tool guidance.
What I will learn next on my own: I want to learn how to verify a user's identity and limit each notes request to the records they are allowed to access.
