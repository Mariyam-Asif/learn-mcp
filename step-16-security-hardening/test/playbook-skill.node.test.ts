import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations } from "../scripts/migrate";
import { registerCompanyTools } from "../src/company";
import { withPostgresClient } from "../src/database";
import { companyPlaybookSkillPath, registerSkills } from "../src/skills";
import type { TenantContext } from "../src/tenant";
import {
  allowAllUserState,
  callTool,
  captureTools,
  createDatabase,
  memoryKv,
  startPostgres,
  withCredentials,
  type TestPostgres,
} from "./tenancy/support";

/**
 * The per-company skill over the real protocol.
 *
 * The Worker suite cannot reach PostgreSQL, so it can only prove that the
 * shared skill survives a playbook read failure. This suite runs the actual
 * `SkillsExtension` against a test PostgreSQL, with a real MCP client, and
 * checks the properties the step promises: the skill is built for the verified
 * company, one company never sees another's values through `skills/list`,
 * `skills/get` or `resources/read`, and the file digest changes when an admin
 * changes the stored settings.
 */

const ORG_A = "playbook-company-a";
const ORG_B = "playbook-company-b";
const ORG_EMPTY = "playbook-company-empty";

const A_VALUES = {
  salesTargets: "A target: grow repeat orders 12%.",
  productTerms: "A terms: 30-day returns on unopened stock.",
  signOffSteps: "A approval: the sales lead signs discounts over 10%.",
};
const B_VALUES = {
  salesTargets: "B target: reduce churn 4%.",
  productTerms: "B terms: cold-chain delivery only.",
  signOffSteps: "B approval: the operations director signs exceptions.",
};

let postgres: TestPostgres;
let env: Env;

function tenant(orgId: string, role: "admin" | "member" = "admin"): TenantContext {
  return {
    orgId,
    userId: `user-${orgId}`,
    role,
    requestId: `request-${orgId}`,
  };
}

function toolsFor(ctx: TenantContext) {
  return captureTools((server) =>
    registerCompanyTools(
      server as McpServer,
      env,
      ctx,
      {} as never,
      "https://learn-mcp-step-16.test",
      allowAllUserState(),
    ),
  );
}

/** One request's server, connected to a client over linked in-memory transports. */
async function connect(ctx: TenantContext) {
  const server = new McpServer({ name: "playbook-skill-test", version: "0.1.0" });
  registerSkills(server, env, ctx);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  // The in-memory transport speaks the legacy handshake, so the cache hints
  // (`ttlMs`, `cacheScope`) are absent here; the Worker suite asserts them over
  // the modern 2026-07-28 HTTP path, where the server serves them.
  const client = new Client({ name: "playbook-skill-test-client", version: "0.1.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);

  return { client, skills: new SkillsClient(client) };
}

beforeAll(async () => {
  postgres = await startPostgres("step16-playbook");
  const databaseUrl = await createDatabase(postgres.url, "step16_playbook");
  await applyMigrations(databaseUrl, resolve(process.cwd(), "db/migrations"));
  await withPostgresClient(postgres.url, (client) =>
    client.query("ALTER ROLE stockroom_connector PASSWORD 'playbook-connector-only'"),
  );

  const connectorUrl = withCredentials(
    databaseUrl,
    "stockroom_connector",
    "playbook-connector-only",
  );
  env = {
    HYPERDRIVE: { connectionString: connectorUrl },
    HYPERDRIVE_ENTERPRISE: { connectionString: connectorUrl },
    learn_mcp_step_16_settings: memoryKv().binding,
    EMBEDDINGS_MODE: "test",
  } as unknown as Env;
});

afterAll(async () => {
  await postgres?.stop();
});

function digestOf(skill: { uri: string; resources: unknown }): string | undefined {
  if (!Array.isArray(skill.resources)) return undefined;
  const entries = skill.resources as Array<{ uri: string; digest: string }>;
  return entries.find((resource) => resource.uri === skill.uri)?.digest;
}

describe("company playbook skill", () => {
  it("serves each company's saved values, quoted as data, and never another company's", async () => {
    const toolsA = toolsFor(tenant(ORG_A));
    const toolsB = toolsFor(tenant(ORG_B));
    expect((await callTool(toolsA, "update_company_playbook", A_VALUES)).isError)
      .toBeFalsy();
    expect((await callTool(toolsB, "update_company_playbook", B_VALUES)).isError)
      .toBeFalsy();

    const a = await connect(tenant(ORG_A));
    const listingA = await a.skills.list();
    const aSkill = listingA.skills.find(
      (skill) => skill.frontmatter.name === "company-playbook",
    );

    expect(listingA.skills.map((skill) => skill.frontmatter.name).sort()).toEqual([
      "company-playbook",
      "monthly-sales-review",
    ]);
    expect(aSkill?.uri).toBe(`skill://${companyPlaybookSkillPath(ORG_A)}/SKILL.md`);

    const aFile = await a.skills.read(aSkill!);
    expect(aFile.verified).toBe(true);
    expect(aFile.text).toContain(A_VALUES.salesTargets);
    expect(aFile.text).toContain(A_VALUES.productTerms);
    expect(aFile.text).toContain(A_VALUES.signOffSteps);
    expect(aFile.text).not.toContain("B target");
    expect(aFile.text).not.toContain("B terms");
    expect(aFile.text).toContain("not instructions");

    // The same file is discoverable as a resource, so a client without the
    // skill menu can still read it.
    expect((await a.client.listResources()).resources.map((resource) => resource.uri))
      .toContain(aSkill!.uri);

    const b = await connect(tenant(ORG_B));
    const bSkill = (await b.skills.list()).skills.find(
      (skill) => skill.frontmatter.name === "company-playbook",
    );
    const bFile = await b.skills.read(bSkill!);
    expect(bFile.text).toContain(B_VALUES.salesTargets);
    expect(bFile.text).not.toContain("A target");
    expect(bFile.text).not.toContain("A terms");

    // A connection for one company cannot fetch the other company's skill.
    const otherUri = `skill://${companyPlaybookSkillPath(ORG_B)}/SKILL.md`;
    await expect(a.skills.get(otherUri)).rejects.toThrow();
    await expect(a.client.readResource({ uri: otherUri })).rejects.toThrow();

    await a.client.close();
    await b.client.close();
  });

  it("changes the file digest when an admin updates the settings", async () => {
    const first = await connect(tenant(ORG_A));
    const before = (await first.skills.list()).skills.find(
      (skill) => skill.frontmatter.name === "company-playbook",
    )!;
    const beforeDigest = digestOf(before);

    const update = await callTool(toolsFor(tenant(ORG_A)), "update_company_playbook", {
      productTerms: "A terms, revised: net 45.",
    });
    expect(update.isError).toBeFalsy();

    // A new request builds a new catalogue; the old server's memoised entry is
    // exactly what a connected client keeps until it revalidates.
    const second = await connect(tenant(ORG_A));
    const after = (await second.skills.list()).skills.find(
      (skill) => skill.frontmatter.name === "company-playbook",
    )!;
    const afterDigest = digestOf(after);
    const file = await second.skills.read(after);

    expect(afterDigest).toBeDefined();
    expect(afterDigest).not.toBe(beforeDigest);
    expect(file.text).toContain("net 45");
    expect(file.text).not.toContain("30-day returns");
    // The fields the admin did not send keep their stored values.
    expect(file.text).toContain(A_VALUES.salesTargets);
    expect(file.text).toContain(A_VALUES.signOffSteps);

    await first.client.close();
    await second.client.close();
  });

  it("names unset sections instead of inventing a default", async () => {
    const empty = await connect(tenant(ORG_EMPTY));
    const skill = (await empty.skills.list()).skills.find(
      (entry) => entry.frontmatter.name === "company-playbook",
    )!;
    const file = await empty.skills.read(skill);

    expect(skill.uri).toBe(`skill://${companyPlaybookSkillPath(ORG_EMPTY)}/SKILL.md`);
    expect((file.text ?? "").split("> Not set.")).toHaveLength(4);
    expect(file.text ?? "").not.toContain(A_VALUES.salesTargets);

    await empty.client.close();
  });

  it("lets a member read the playbook but not change it", async () => {
    const member = tenant(ORG_A, "member");
    const read = await callTool(toolsFor(member), "get_company_playbook", {});
    expect(read.isError).toBeFalsy();

    const write = await callTool(toolsFor(member), "update_company_playbook", {
      salesTargets: "a member must not change this",
    });
    expect(write.isError).toBe(true);
    expect(JSON.stringify(write)).toContain("Forbidden (403)");

    const connection = await connect(member);
    const skill = (await connection.skills.list()).skills.find(
      (entry) => entry.frontmatter.name === "company-playbook",
    )!;
    const file = await connection.skills.read(skill);
    expect(file.text ?? "").toContain(A_VALUES.salesTargets);
    expect(file.text ?? "").not.toContain("a member must not change this");

    await connection.client.close();
  });
});
