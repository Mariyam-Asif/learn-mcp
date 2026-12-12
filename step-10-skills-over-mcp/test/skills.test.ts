/// <reference types="@cloudflare/vitest-plugin/types" />

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ensureAuthSchema,
  seedTestIdentity,
  testAdminToken,
  TEST_ORG_ID,
  TEST_RESOURCE,
} from "./support";

type SkillEntry = {
  uri: string;
  frontmatter: { name: string; description: string };
  resources: Array<{ uri: string; digest: string; size: number }>;
};

type McpMessage = {
  result?: {
    skills?: SkillEntry[];
    skill?: SkillEntry;
    resources?: Array<{ uri: string; name: string; mimeType?: string }>;
    contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
    resultType?: string;
    ttlMs?: number;
    cacheScope?: string;
    capabilities?: {
      resources?: unknown;
      extensions?: Record<string, unknown>;
    };
  };
  error?: { code: number; message: string };
};

const SKILL_URI = "skill://monthly-sales-review/SKILL.md";
const TEMPLATE_URI = "skill://monthly-sales-review/references/summary-template.md";
const COMPANY_PLAYBOOK_URI = `skill://org/${TEST_ORG_ID}/company-playbook/SKILL.md`;

async function callMcp(
  method: "server/discover" | "skills/list" | "skills/get" | "resources/list" | "resources/read",
  id: number,
  params: Record<string, unknown> = {},
): Promise<{ status: number; message: McpMessage }> {
  // The stateless handler routes resource-style calls by the URI they name.
  const name = method === "skills/get" || method === "resources/read"
    ? params.uri
    : undefined;
  const response = await exports.default!.fetch(new Request(TEST_RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await testAdminToken()}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "step-10-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  }));
  const text = await response.text();
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
  return {
    status: response.status,
    message: JSON.parse(dataLine?.slice(5).trim() ?? text) as McpMessage,
  };
}

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `sha256:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

describe("Step 10 shared skill", () => {
  beforeAll(async () => {
    await ensureAuthSchema();
    await seedTestIdentity();
  });

  it("advertises the skills extension beside the resources capability", async () => {
    const { status, message } = await callMcp("server/discover", 0);

    expect(status).toBe(200);
    expect(message.result?.capabilities?.resources).toBeDefined();
    expect(
      message.result?.capabilities?.extensions?.["io.modelcontextprotocol/skills"],
    ).toBeDefined();
  });

  it("lists the shared skill with a complete manifest and a private cache hint", async () => {
    const { status, message } = await callMcp("skills/list", 1);
    const skill = message.result?.skills?.find((entry) => entry.uri === SKILL_URI);

    expect(status).toBe(200);
    expect(message.result?.cacheScope).toBe("private");
    expect(message.result?.ttlMs).toBe(0);
    expect(skill?.frontmatter.name).toBe("monthly-sales-review");
    expect(skill?.frontmatter.description.length).toBeGreaterThan(0);
    expect(skill?.resources.map((resource) => resource.uri)).toEqual([
      SKILL_URI,
      TEMPLATE_URI,
    ]);
    for (const resource of skill?.resources ?? []) {
      expect(resource.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(resource.size).toBeGreaterThan(0);
    }
  });

  it("keeps every listed skill scoped to the caller's company", async () => {
    const { message } = await callMcp("skills/list", 70);
    const skills = message.result?.skills ?? [];

    // The Worker suite has no PostgreSQL, so the company playbook is usually
    // absent here: the shared skill must survive that failure. When a real
    // database is available the playbook is present, and it may name only the
    // verified company. The cross-tenant behaviour of the playbook itself is
    // covered by test/playbook-skill.node.test.ts.
    for (const skill of skills.filter((entry) =>
      entry.frontmatter.name === "company-playbook"
    )) {
      expect(skill.uri).toBe(COMPANY_PLAYBOOK_URI);
      expect(skill.uri).not.toContain("another-company");
    }
    expect(skills.map((entry) => entry.frontmatter.name)).toContain(
      "monthly-sales-review",
    );

    const deniedGet = await callMcp("skills/get", 71, {
      uri: "skill://org/another-company/company-playbook/SKILL.md",
    });
    expect(deniedGet.message.error?.code).toBe(-32602);

    const deniedRead = await callMcp("resources/read", 72, {
      uri: "skill://org/another-company/company-playbook/SKILL.md",
    });
    expect(deniedRead.message.error?.code).toBe(-32602);
    expect(deniedRead.message.result?.contents).toBeUndefined();
  });

  it("serves each manifest entry through resources/read with a matching digest and size", async () => {
    const { message: listed } = await callMcp("skills/list", 2);
    const skill = listed.result?.skills?.find((entry) => entry.uri === SKILL_URI);

    for (const [index, resource] of (skill?.resources ?? []).entries()) {
      const { status, message } = await callMcp("resources/read", 10 + index, { uri: resource.uri });
      const content = message.result?.contents?.[0];
      const text = content?.text ?? "";

      expect(status).toBe(200);
      expect(content?.uri).toBe(resource.uri);
      expect(content?.mimeType).toBe("text/markdown");
      expect(new TextEncoder().encode(text).byteLength).toBe(resource.size);
      expect(await sha256(text)).toBe(resource.digest);
    }
  });

  it("answers skills/get for the listed URI and refuses an unknown skill", async () => {
    const { status, message } = await callMcp("skills/get", 20, { uri: SKILL_URI });
    const unknown = await callMcp("skills/get", 21, { uri: "skill://not-ours/SKILL.md" });

    expect(status).toBe(200);
    expect(message.result?.skill?.uri).toBe(SKILL_URI);
    expect(unknown.message.error?.code).toBe(-32602);
  });

  it("does not read a file outside the manifest", async () => {
    const { status, message } = await callMcp("resources/read", 30, {
      uri: "skill://monthly-sales-review/private.md",
    });

    expect(status).toBe(200);
    expect(message.result?.contents).toBeUndefined();
    expect(message.error?.code).toBe(-32602);
  });

  it("lists the skill's files as resources so a client can discover them", async () => {
    const { status, message } = await callMcp("resources/list", 40);
    const uris = (message.result?.resources ?? []).map((resource) => resource.uri);

    expect(status).toBe(200);
    expect(uris).toContain(SKILL_URI);
    expect(uris).toContain(TEMPLATE_URI);
  });
});
