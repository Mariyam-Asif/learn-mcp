Live `/mcp` URL: https://learn-mcp-step-01.mariyamasif.workers.dev/mcp

## Overview

This is Stockroom's minimal remote MCP server. It lets AI clients call simple tools over the internet.

## Architecture

Cloudflare Workers runs the TypeScript server. MCP requests use Streamable HTTP at `/mcp`. The handler is created once, while its factory creates a fresh `McpServer` and registers the tools for every request. This keeps overlapping requests isolated. Step 01 has no authentication.

## Available tools

- `greet` requires a `name` string and returns a friendly Stockroom greeting.
- `get_time` accepts an optional IANA timezone and defaults to UTC. An invalid timezone returns a clear tool error.

## Prerequisites

- Node.js and npm
- A Cloudflare account
- Wrangler, installed locally with `npm install`

## Run locally

From this folder, run `npm install`, then `npm run dev`. Wrangler prints the local Worker URL; connect MCP Inspector to that URL with `/mcp` at the end.

## Test

- `npm test` runs the Workers-runtime test with 20 concurrent `greet` calls.
- `npm run typecheck` generates Worker types and checks the TypeScript code.
- To inspect tools manually, run `npx @modelcontextprotocol/inspector` and connect to the local `/mcp` endpoint.

## Deploy

Sign in to your Cloudflare account with `npx wrangler login` and finish the browser flow, then run `npm run deploy`. Wrangler prints the deployed Worker URL; add `/mcp` to use the MCP endpoint. A `workers.dev` account subdomain must be configured before the first deploy.

## AI client connections

The server connected successfully as **Learn MCP - STEP 01** in Claude.ai, Claude Desktop, and ChatGPT. Each client called `greet` with `Mariyam` and returned `Hello, Mariyam! Welcome to Stockroom.`

## Verification results

- The Workers-runtime test passed with 20 concurrent `greet` requests, each receiving its own name.
- `npm run typecheck` passed.
- Live tests of `greet` and `get_time` passed against the deployed endpoint. `get_time` was checked with UTC and Asia/Karachi; an invalid timezone returned the expected tool error.
