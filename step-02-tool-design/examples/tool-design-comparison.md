# Tool design comparison: finding a customer note

This example contrasts a deliberately vague design with the production `get_note` tool in `src/index.ts`.

| Design choice | Educational bad example | Production `get_note` |
| --- | --- | --- |
| Name | `find` could mean searching for many kinds of things. | `get_note` clearly means retrieving one note. |
| Description | “Find something” does not say what it finds or when to use it. | Explains that it retrieves one Stockroom note, when to use it, the needed identifiers, what it returns, and the possible KV visibility delay. |
| Inputs | An optional `query` string does not tell the model which customer or note to identify. It also accepts no input. | Requires `customerName` and `noteId`. The customer name is trimmed and length-limited; the note ID must be a UUID. Each input has a description. |
| Result | The bad example defines no return shape. | Declares a `savedNoteSchema` output containing the note's ID, customer name, content, and creation time, and returns that structure on success. |

The model can more easily select `get_note` when a request asks for one known note because its name and description match that task and its schema tells the model what information to provide. These details improve the likelihood of correct selection; they cannot guarantee that a model will always choose correctly.

**Example request:** “Show me the note with ID `8a888110-9a82-4a2e-9ce7-cc2113e57247` for Acme Distributors.” This should lead to `get_note` with `customerName` set to “Acme Distributors” and `noteId` set to the supplied UUID.

`examples/bad-tool-design.ts` is only a teaching example. It is not registered with the server, does not connect to KV, and does not implement retrieval.
