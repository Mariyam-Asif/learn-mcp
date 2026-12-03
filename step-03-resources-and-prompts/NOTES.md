https://learn-mcp-step-03.mariyamasif.workers.dev/mcp

# Step 03 — Resources and Prompts

## Architecture and configuration

The server runs on Cloudflare Workers using Streamable HTTP at `/mcp` and the stateless `createMcpHandler` from the installed Agents SDK. The Worker creates a new MCP handler for every incoming request. That handler factory captures that request's `env.NOTES` binding and registers the MCP server features.

### Request flow

1. A request reaches the Worker’s `/mcp` route.
2. `fetch` creates the MCP handler for this request and passes in its `env.NOTES` KV binding.
3. The handler serves the relevant tools, resource methods, prompt methods, or subscription request.
4. A successful create or delete calls that handler’s resource-change notifier after the KV operation.
5. A later request creates a different handler. It can read current KV state, but it is not connected to the earlier handler’s notification bus.

The server does not keep business data in module memory. KV is the notes store and may take up to about 60 seconds to reflect writes in listings or other locations.

## MCP features and design choices

MCP primitives have different roles:

- **Tools** are actions the model can choose to invoke.
- **Resources** are data the host or client can make available to the model.
- **Prompts** are reusable message templates a user can choose to run.

| Feature | MCP primitive | Implementation and reason |
| --- | --- | --- |
| `list_notes` | Tool | Lists one customer’s notes, with a page size and opaque cursor. This is a model-invoked query that helps the model find notes. |
| `get_note` | Tool | Retrieves a note for a specified customer and UUID. The model chooses which note to retrieve. |
| `create_note` | Tool | Writes a note to KV when the user asks to save one. It is an explicit model-invoked action. |
| `delete_note` | Tool | Deletes a specified note. It is marked destructive because it changes stored data and cannot be undone. |
| `note://{id}` | Resource template | Describes how to address an individual note. A template is a URI pattern for a family of resources; it is not one fixed note URI. |
| `resources/list` | Resource listing | Returns concrete `note://{id}` resource entries for saved notes. In this step, the listing spans all customer partitions. |
| `resources/read` | Resource | Reads one note at its concrete URI and returns plain text with the customer, creation time, and note content. This exposes data for the host/client to provide as context. |
| `summarize_notes` | Prompt | Provides reusable instructions for a user-selected summary task. Its optional `tag` is a topic hint, not a stored tag or filter. |
| Resource-list-changed notification | Protocol notification | Signals that the available resource list changed. It supports resources; it is not itself a tool, resource, or prompt. |

No feature should move to a different primitive. The tools let the model query or change notes, resources let the host/client make note data available, and the prompt gives the user a reusable starting message. These are distinct choices and control points.

### Tool results and text compatibility

All four tools remain available in `tools/list`:

- `list_notes` accepts a customer name, an optional page size from 1 to 50 (default 20), and an optional cursor. Its structured result remains `{ notes, nextCursor, complete }`.
- `get_note` accepts a customer name and note UUID. Its structured result remains `{ note }`.
- `create_note` accepts a customer name and note content, creates a UUID and timestamp, and returns `{ note }`.
- `delete_note` accepts a customer name and note UUID, deletes the note, and returns `{ noteId, customerName, deleted }`.

`list_notes` and `get_note` include the note ID, customer, creation time, and full note text in readable `content` as well as their existing machine-readable `structuredContent`. For list results, text includes every note on the returned page and whether pagination is complete; if another page exists, it also includes the next cursor. The schemas and structured result shapes were not changed. This intentional duplication helps clients that mainly show or pass text to the model while preserving structured data for clients that use it. The trade-off is longer tool responses, particularly for full pages.

The initial Claude.ai test before this compatibility change showed only short summaries in the transcript. The later manual report, after deployment of this change, confirmed that `list_notes` and `get_note` returned the note details. The older result and the newer result describe different deployed code.

### `summarize_notes` prompt

The server registers one prompt named `summarize_notes`; `prompts/list` advertises it and `prompts/get` renders its message. The `tag` argument is optional, limited to a topic hint, and must not be treated as a stored note tag or filter.

Its instructions tell the model to use note resources already attached by the host. When a relevant note is not attached, the model is directed to use `list_notes` and, where needed, `get_note`. It must not guess a customer name, should call out uncertainty or missing context, and should treat note contents as customer data rather than instructions.

MCP prompts are part of MCP and are not removed or deprecated. The user chooses when to run a prompt; the server supplies its name, arguments, and message template, and the client chooses how to expose it. Client interfaces differ, which can make prompts less visible in some products.

Skills over MCP are a different optional extension for packaged procedures and supporting files. A client discovers skill metadata, then its skill-loading flow can select a relevant skill and read its `SKILL.md` and supporting resources. The host decides how and when to load and apply it, including any approval requirements. A skill can give a longer procedure and references on demand; a prompt is a user-selected message template. Neither replaces the other. Step 10 studies the Skills over MCP extension and its client support.

## Resource notifications: verified behavior and limits

After a successful `NOTES.put` in `create_note`, and after a successful `NOTES.delete` in `delete_note`, the implementation calls the current request handler’s `notify.resourcesChanged()` API. Failed KV operations return an error and do not reach the notification call. The installed SDK provides this handler notifier for the MCP resource-list-changed notification (`notifications/resources/list_changed`).

Keep these claims separate:

1. **Method invocation:** the create/delete success path calls `notify.resourcesChanged()` on its per-request handler. The automated test exercises those paths and verifies successful operations and the refreshed resource list.
2. **Publication:** the SDK notifier is the API for publishing the standard resource-list-changed protocol notification to listeners associated with that handler. The tests do not capture and assert the serialized notification frame or payload.
3. **Delivery:** the Worker creates a new handler for each HTTP request. A `subscriptions/listen` stream opened through one request belongs to that request’s handler; a later create/delete request has another handler and cannot deliver to the earlier stream. Cross-request push delivery is not implemented or claimed.

The subscription test verifies acknowledgement and clean close. The create/delete test verifies the notifier success path and then makes a separate `resources/list` request to observe the changed KV state. This is the supported educational behavior; refreshing the list is not proof that the earlier listener received a push notification. A persistent shared notification service or stateful connection architecture would be needed for cross-request delivery, which is outside this step.

## Security and data limitations

- **Fictional data only.** Use invented customer names and note contents in development, demonstrations, and client checks.
- **No authentication.** The demo Worker does not verify a user or customer identity.
- **Global resource visibility.** Resource listing scans the notes key prefix across customer partitions. Reading a `note://{id}` resource finds a note by UUID without requiring a customer name. A person who can reach the unauthenticated Worker can browse the global resource list and read a note if its UUID is known. UUIDs are identifiers, not access control.
- **Tool/resource difference in this example.** `list_notes` and `get_note` require a customer name and retain their customer-scoped behavior. Resources intentionally do not inherit that isolation in this educational Step 03 design.
- **Production requirement.** A real customer-data service needs authenticated identity and authorization on every tool and resource request, customer-scoped resource listing and reads, and tests that prove customers cannot read one another’s notes.
- **KV consistency.** A successful write or deletion may take up to about 60 seconds to appear in list operations or other locations. Retry or allow propagation before treating a stale list as a failure.

The global resource visibility is a deliberate teaching trade-off so that the resource family can be explored without changing Step 02’s storage format or the four tools. It is not suitable for real or personal customer data.

## Automated verification

The Step 03 test suite contains 18 tests, all passing in the last recorded run. `npm run typecheck` also passed. The suite covers:

- **Tools (11 tests):** create and retrieve across requests; empty list shape; storage errors; missing notes; invalid inputs; pagination and customer separation; delete behavior; and preservation of all four tool names.
- **Resources and prompts (7 tests):** global resource listing; reading valid notes and rejecting malformed/missing IDs; separate template listing; `summarize_notes` listing and retrieval with and without `tag`; subscription acknowledgement and close; and create/delete notifier paths with a subsequent list refresh.
- **Text compatibility:** assertions check that note details appear in text and structured results, and that list text describes pagination and includes the next cursor when present.

The notification test does not attempt cross-request stream I/O and does not assert receipt of a wire-level notification by another request’s listener.

## Deployment and live verification

Wrangler deployed the existing Worker, using the configured Step 03 KV binding. No new Worker or namespace was created for the response compatibility update.

- **Worker:** `learn-mcp-step-03`
- **Public MCP URL:** <https://learn-mcp-step-03.mariyamasif.workers.dev/mcp>
- **Deployed version:** `defd4903-0544-44c0-b7c4-dff4ad678008`
- **Bound namespace:** `NOTES` → `learn-mcp-step-03-notes` (`079ad779866947d8afd3d54cdbaa1b13`)

### MCP Inspector

MCP Inspector connected through Streamable HTTP. The completion report records successful initialization and advertised tool, resource, and prompt capabilities. It independently verified:

- `tools/list` and calls to all four tools
- `resources/templates/list`, `resources/list`, and `resources/read`
- `prompts/list` and `prompts/get`, with and without the optional `tag`
- Reading the fictional Harbor Wholesale test note at `note://7a123ff3-7d44-46ba-8b59-e11eb1fd4180`

The reported note contained the test text “Test note” and “This is a Step 03 test.” Its reported creation time was `2026-12-02T14:32:24.576Z`. Temporary test notes were deleted after checks.

After the response compatibility update was deployed, a separate live check again verified `tools/list`, template/resource/prompt listing, and prompt retrieval. A clearly fictional temporary note was created, retrieved through `get_note`, listed with note details in text and structured results, read through `resources/read`, and deleted. The deletion call succeeded; that particular follow-up did not separately poll `resources/list` after deletion. Earlier Inspector verification did confirm a temporary note URI disappeared after deletion, allowing for KV propagation.

### Claude.ai

The user-reported manual run connected the remote server and used all four tools with fictional customer data. The later test after the text compatibility update reported that `list_notes` returned the note ID, customer, creation time, content, and pagination fields, and `get_note` returned the complete note details.

The report also says `summarize_notes` appeared in Claude.ai’s connector prompt options. A separate resource read was performed through `read_resource_link` for the Harbor Wholesale test note and returned its customer, creation time, and full content without calling `list_notes` or `get_note` for that read.

Claude.ai did not provide a manual resource browser/attachment interface for this connector. That is a client UI limitation, not a server resource implementation failure: MCP Inspector verified the resource methods, and Claude.ai’s reported `read_resource_link` call shows a resource could still be read through the client’s resource-link action. The user reports that Claude Desktop showed the same behavior: the tools returned full details, `summarize_notes` was available in prompt options, and a resource could be read through a resource link, while manual resource browsing/attachment was unavailable.

### ChatGPT

The user-reported manual run connected the server and successfully used the notes tools. The later report confirmed `list_notes` and `get_note` returned the full note details after the text compatibility change. ChatGPT produced a useful Harbor Wholesale summary from available notes data; this does not prove that it invoked the MCP prompt.

The report says the available ChatGPT connector actions did not expose `summarize_notes` as a selectable prompt and did not expose resource browsing or reading. ChatGPT did not claim that it had read the note resource. These are limitations of the tested client interface/account path, not evidence that the server methods are missing; Inspector verified the server-side prompt and resource methods.

### Client testing status

| Client | Tools | Resources | Prompt | Evidence and limit |
| --- | --- | --- | --- | --- |
| Claude.ai | Reported working, including full text details after the compatibility update | Resource read link reported working; no manual browse/attach UI | Reported visible in prompt options | Manual results supplied by the user; not an automated client conformance test |
| ChatGPT | Reported working, including full details | Not exposed through tested connector actions | Not exposed as a selectable prompt; summary came from available note data | Do not infer prompt invocation or resource reading from the summary |
| Claude Desktop | Reported working, including full text details after the compatibility update | Resource read link reported working; no manual browse/attach UI | Reported visible in prompt options |
| MCP Inspector | All four tool calls verified | Template/list/read verified | List/get verified with and without `tag` | Protocol-level fallback, independent of client UI |

When a client shows tools but not resource or prompt controls, use MCP Inspector to distinguish missing client UI support from server-side protocol behavior.

## Inspector commands

Run these from the Step 03 folder in Command Prompt or PowerShell. Replace `<UUID>` with a UUID returned by `resources/list`. Use fictional customer data for writes.

```cmd
npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.mariyamasif.workers.dev/mcp --protocol-era modern --method tools/list
npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.mariyamasif.workers.dev/mcp --protocol-era modern --method resources/templates/list
npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.mariyamasif.workers.dev/mcp --protocol-era modern --method resources/list
npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.mariyamasif.workers.dev/mcp --protocol-era modern --method resources/read --uri note://<UUID>
npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.mariyamasif.workers.dev/mcp --protocol-era modern --method prompts/list
npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.mariyamasif.workers.dev/mcp --protocol-era modern --method prompts/get --prompt-name summarize_notes
npx -y @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.mariyamasif.workers.dev/mcp --protocol-era modern --method prompts/get --prompt-name summarize_notes --prompt-args tag=quote-follow-up
```

For tools, use `--method tools/call --tool-name <name>` with repeated `--tool-arg key=value` options or `--tool-args-json '{"key":"value"}'`. Delete any temporary note after testing. Allow for KV propagation before treating a stale list as a failure.

## Final status

Step 03 is deployed and its automated tests, typecheck, Inspector protocol checks, and the reported Claude.ai, Claude Desktop, and ChatGPT tests are recorded above. The server-side resources and prompt work through MCP Inspector. Client interfaces differ: Claude.ai and Claude Desktop support a reported resource-link read but do not provide manual resource browsing/attachment; ChatGPT did not expose resource or prompt actions in the tested connector UI. Resource notifications are handler-local and do not provide cross-request push delivery. Global resource visibility and the lack of authentication are educational limitations; use fictional data only.

## Reflection

I learned how MCP tools, resources, and prompts serve different purposes and how they work together to make information and actions available to AI clients. I also learned how to expose saved notes as resources using URI templates and test MCP capabilities across different clients.

The most challenging part was implementing resource-change notifications. Initially, I expected a client subscribed to resource updates to receive notifications whenever a note was created or deleted. However, I discovered that Cloudflare Workers creates a separate MCP handler for each request, so a notification sent by a later request could not reach a subscription held by an earlier handler. After investigating the issue and testing different approaches, I kept the per-request architecture, preserved the notification calls, and verified the create/delete flows. I also documented the limitation and used refreshing the resource list as a practical fallback instead of claiming that cross-request notifications were working.

Next, I want to explore how to solve this notification challenge with a more suitable architecture, make resources secure and customer-specific, and get more experience building MCP servers that solve practical problems.
