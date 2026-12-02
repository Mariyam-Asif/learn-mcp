import { z } from "zod";

/**
 * EDUCATIONAL EXAMPLE ONLY. This vague, loosely defined tool is not registered
 * with the MCP server and does not retrieve notes.
 */
export const badGetNoteExample = {
  name: "find",
  description: "Find something.",
  inputSchema: {
    query: z.string().optional(),
  },
};
