import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEPLOY_TARGETS,
  ensureDeployedSigningKey,
  mintAccessToken,
  readDeployedBetterAuthSecret,
  resolveCfProfile,
  resolveDeployEnv,
  type DeployEnv,
} from "./deploy-targets";
import { fetchMcpToolList } from "./eval-tools";

/**
 * A small read-only smoke test for a deployed environment. It mints a
 * five-minute read token for the environment's test Company A from that
 * environment's own D1 signing key, lists the MCP tools, and makes one
 * read-only tool call (`get_sales_summary`). Use it after a deploy to prove
 * the public `/mcp` endpoint, token verification, membership lookup and
 * database path still work together.
 *
 * It never prints tokens or secrets, and it changes no data.
 */

type CliOptions = {
  env: DeployEnv;
  profile?: string;
  mcpUrl?: string;
  help: boolean;
};

const USAGE = `Usage: npm run smoke:staging | npm run smoke:production -- [options]

Lists tools and makes one read-only call against a deployed server.
Requires Cloudflare CLI access to the environment's D1 (a profile locally, or
CLOUDFLARE_API_TOKEN in CI) and that environment's BETTER_AUTH_SECRET in the
process environment or .dev.vars.<mode>.

Options:
  --env <name>        staging or production (default staging)
  --profile <name>    Cloudflare CLI profile (default from CLOUDFLARE_PROFILE or third-account)
  --mcp-url <url>     Override the environment's MCP URL
  --help, -h          Show this help
`;

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = { env: "staging", help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--env") {
      const value = args[index + 1];
      if (!value) throw new Error("--env needs a value (staging or production).");
      options.env = resolveDeployEnv(value);
      index += 1;
    } else if (arg === "--profile") {
      const value = args[index + 1];
      if (!value) throw new Error("--profile needs a value.");
      options.profile = value;
      index += 1;
    } else if (arg === "--mcp-url") {
      const value = args[index + 1];
      if (!value) throw new Error("--mcp-url needs a value.");
      options.mcpUrl = value;
      index += 1;
    } else {
      throw new Error(`Unknown option "${arg}". Use --help.`);
    }
  }
  return options;
}

function decodeMcpResponse(raw: string, contentType: string): unknown {
  const trimmed = raw.trim();
  if (
    contentType.includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:")
  ) {
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let index = dataLines.length - 1; index >= 0; index -= 1) {
      try {
        const parsed = JSON.parse(dataLines[index]!) as unknown;
        if (parsed && typeof parsed === "object") return parsed;
      } catch {
        // Try the next event line.
      }
    }
    throw new Error("The MCP response was not readable SSE JSON.");
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error(`The MCP response was not valid JSON: ${trimmed.slice(0, 300)}`);
  }
}

async function callReadTool(
  mcpUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; structured: unknown }> {
  const response = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "learn-mcp-step-18-smoke",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${raw.slice(0, 300)}`);
  }
  const rpc = decodeMcpResponse(
    raw,
    response.headers.get("content-type") ?? "",
  ) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type?: string; text?: string }>;
      structuredContent?: unknown;
    };
    error?: { code?: number; message?: string };
  };
  if (rpc.error) {
    throw new Error(`JSON-RPC error ${rpc.error.code ?? "?"}: ${rpc.error.message ?? "unknown"}`);
  }
  if (!rpc.result) throw new Error("MCP response had no result.");
  return {
    isError: rpc.result.isError === true,
    text: (rpc.result.content ?? [])
      .filter((item) => item.type === "text")
      .map((item) => item.text ?? "")
      .join("\n"),
    structured: rpc.result.structuredContent,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }

  const target = DEPLOY_TARGETS[options.env];
  const mcpUrl = options.mcpUrl ?? target.mcpUrl;
  const mintTarget = { ...target, mcpUrl };
  const profile = await resolveCfProfile(options.profile, options.env);
  const secret = await readDeployedBetterAuthSecret(options.env);
  const signingKey = await ensureDeployedSigningKey(target, profile);
  const token = await mintAccessToken({
    target: mintTarget,
    signingKey,
    betterAuthSecret: secret,
    identity: target.companies.A,
    azp: "stockroom-smoke-test",
    scope: "openid profile email offline_access stockroom:read",
    expiresIn: "5m",
  });

  const tools = await fetchMcpToolList({ mcpUrl, token });
  const required = ["get_sales_summary", "list_orders"];
  const missing = required.filter((name) => !tools.some((tool) => tool.name === name));
  if (missing.length > 0) {
    throw new Error(`Smoke test failed: tools/list did not include ${missing.join(", ")}.`);
  }

  const result = await callReadTool(mcpUrl, token, "get_sales_summary", {
    groupBy: "month",
    year: 2025,
    limit: 50,
  });
  if (result.isError) {
    throw new Error(`Smoke test failed: get_sales_summary returned an error: ${result.text}`);
  }
  const structured = result.structured as { rows?: unknown[] } | undefined;
  const rowCount = Array.isArray(structured?.rows) ? structured.rows.length : null;
  console.log(
    `Smoke OK (${options.env}): listed ${tools.length} tools; get_sales_summary returned ${rowCount ?? "a structured"} row(s) for ${target.companies.A.label}.`,
  );
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
