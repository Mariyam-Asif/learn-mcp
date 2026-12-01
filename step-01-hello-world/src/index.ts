import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      description: "Greet a person by name.",
      inputSchema: {
        name: z.string().trim().min(1).max(100).describe("The name to greet."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;

      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Get the current date and time in an IANA timezone, such as America/New_York. Uses UTC when no timezone is provided.",
      inputSchema: {
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("An IANA timezone, such as Europe/London. Defaults to UTC."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const requestedTimezone = timezone ?? "UTC";

      try {
        const time = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: requestedTimezone,
        }).format(new Date());

        return {
          content: [{ type: "text", text: `Current time in ${requestedTimezone}: ${time}` }],
          structuredContent: { timezone: requestedTimezone, time },
        };
      } catch {
        const message = `Invalid IANA timezone: ${requestedTimezone}. Try a timezone such as UTC or America/New_York.`;

        return {
          content: [{ type: "text", text: message }],
          isError: true,
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
