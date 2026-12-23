import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { withPostgresClient } from "../../src/database";
import type { UserState } from "../../src/user-state";

/**
 * Helpers for the cross-tenant suite.
 *
 * The Worker suite runs in the Workers runtime and uses the local D1 binding.
 * The database suite runs in Node against a test-owned PostgreSQL container,
 * because the Workers runtime cannot start Docker. Both suites use the two
 * companies `tenancy-a` (shared) and `tenancy-b` (dedicated).
 */

const execFileAsync = promisify(execFile);

export type TestPostgres = {
  /** Connection string for the container's default database. */
  url: string;
  stop: () => Promise<void>;
};

/** Start one container for this suite and wait until it answers. */
export async function startPostgres(prefix: string): Promise<TestPostgres> {
  const containerName = `${prefix}-${randomUUID().slice(0, 8)}`;
  let containerId: string | undefined;

  try {
    const started = await execFileAsync(
      "docker",
      [
        "run",
        "--rm",
        "--detach",
        "--name",
        containerName,
        "--env",
        "POSTGRES_PASSWORD=step17-tenancy-only",
        "--env",
        "POSTGRES_DB=step17_tenancy",
        "--publish",
        "127.0.0.1::5432",
        // Postgres 17 with pgvector, matching Neon, because every tenant
        // database runs migration 011 and needs the `vector` type.
        "pgvector/pgvector:pg17",
      ],
      { timeout: 120_000 },
    );
    containerId = started.stdout.trim();
    const portResult = await execFileAsync("docker", ["port", containerId, "5432/tcp"]);
    const port = portResult.stdout.trim().split(":").at(-1);
    if (!port || !/^\d+$/.test(port)) {
      throw new Error("Docker did not publish a PostgreSQL port.");
    }

    let ready = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        await execFileAsync("docker", [
          "exec",
          containerId,
          "psql",
          "-U",
          "postgres",
          "-d",
          "step17_tenancy",
          "-c",
          "SELECT 1",
        ]);
        ready = true;
        break;
      } catch {
        await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      }
    }
    if (!ready) throw new Error("The PostgreSQL test container did not become ready.");

    return {
      url: `postgresql://postgres:step17-tenancy-only@127.0.0.1:${port}/step17_tenancy`,
      stop: async () => {
        await execFileAsync("docker", ["stop", containerId ?? containerName], {
          timeout: 30_000,
        }).catch(() => undefined);
      },
    };
  } catch (error) {
    if (containerId) {
      await execFileAsync("docker", ["stop", containerId], { timeout: 30_000 }).catch(
        () => undefined,
      );
    }
    throw new Error(
      "Could not start the test-owned PostgreSQL container. Start Docker Desktop and retry npm test.",
      { cause: error },
    );
  }
}

/** Replace the database name in a PostgreSQL connection string. */
export function databaseUrlFor(connectionString: string, name: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Use a different role and password with the same host, port and database. */
export function withCredentials(
  connectionString: string,
  user: string,
  password: string,
): string {
  const url = new URL(connectionString);
  url.username = user;
  url.password = password;
  return url.toString();
}

/** Create a database on the container's admin connection. */
export async function createDatabase(
  adminUrl: string,
  name: string,
): Promise<string> {
  await withPostgresClient(adminUrl, (client) =>
    client.query(`CREATE DATABASE ${name}`),
  );
  return databaseUrlFor(adminUrl, name);
}

export type MemoryKv = {
  /** The raw store, so a test can inspect what was actually written. */
  store: Map<string, string>;
  binding: KVNamespace;
};

/**
 * An in-memory stand-in for the settings KV namespace. The suite inspects
 * `store` to prove that a key written for one company is absent for another.
 */
export function memoryKv(): MemoryKv {
  const store = new Map<string, string>();
  const binding = {
    async get(key: string, type?: string): Promise<unknown> {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    async list(options: { prefix?: string } = {}): Promise<{
      keys: Array<{ name: string }>;
      list_complete: boolean;
      cursor: string;
    }> {
      const prefix = options.prefix ?? "";
      return {
        keys: [...store.keys()]
          .filter((key) => key.startsWith(prefix))
          .map((name) => ({ name })),
        list_complete: true,
        cursor: "",
      };
    },
  } as unknown as KVNamespace;
  return { store, binding };
}

export type MemoryQueue = {
  /** Every message body the Worker sent, in order. */
  messages: unknown[];
  /** Make the next send fail once, so a test can prove pending work is retried. */
  failNextSend: (message: string) => void;
  binding: Queue;
};/**
 * An in-memory stand-in for a queue producer binding.
 *
 * The Node suites cannot run a queue consumer, so this records what the tool
 * put on the queue instead: enough to assert the message shape, the tenant
 * envelope and that a refused file queued nothing.
 */
export function memoryQueue(): MemoryQueue {
  const messages: unknown[] = [];
  let failure: string | null = null;
  const binding = {
    async send(body: unknown): Promise<void> {
      if (failure !== null) {
        const message = failure;
        failure = null;
        throw new Error(message);
      }
      messages.push(body);
    },
    async sendBatch(batch: Array<{ body: unknown }>): Promise<void> {
      if (failure !== null) {
        const message = failure;
        failure = null;
        throw new Error(message);
      }
      for (const message of batch) messages.push(message.body);
    },
  } as unknown as Queue;
  return {
    messages,
    failNextSend: (message) => {
      failure = message;
    },
    binding,
  };
}

export type MemoryWorkflow = {
  /** Every run the tool asked Cloudflare to create, in order. */
  created: Array<{ id: string; params: unknown }>;
  /** Every instance ID a status read asked about, in order. */
  read: string[];
  /** Instance IDs the task cancellation handler terminated. */
  terminated: string[];
  /** Every event sent to a run, in order, with the instance it targeted. */
  events: Array<{ id: string; type: string; payload: unknown }>;
  /** Make the next `create` call fail with this message. */
  failNextCreate: (message: string) => void;
  /** Make the next `sendEvent` call fail with this message. */
  failNextSendEvent: (message: string) => void;
  /** Pretend a run reached this state, for a status read. */
  setStatus: (id: string, status: InstanceStatus) => void;
  binding: Workflow;
};

/**
 * An in-memory stand-in for a Workflow binding.
 *
 * The Node suite has no Workflows runtime, so this records what a tool asked
 * for instead: the instance ID, the params (which carry the tenant envelope)
 * and which runs a status read looked at. A test can also make the next create
 * fail, to prove the report row records why no run was made.
 */
export function memoryWorkflow(): MemoryWorkflow {
  const created: Array<{ id: string; params: unknown }> = [];
  const read: string[] = [];
  const terminated: string[] = [];
  const events: Array<{ id: string; type: string; payload: unknown }> = [];
  const statuses = new Map<string, InstanceStatus>();
  let failure: string | null = null;
  let sendFailure: string | null = null;

  const instance = (id: string) => ({
    id,
    async status(): Promise<InstanceStatus> {
      const status = statuses.get(id);
      if (!status) throw new Error(`No Workflow instance "${id}".`);
      return status;
    },
    async terminate(): Promise<void> {
      terminated.push(id);
      statuses.set(id, { status: "terminated" });
    },
    async sendEvent(event: { type: string; payload?: unknown }): Promise<void> {
      if (sendFailure !== null) {
        const message = sendFailure;
        sendFailure = null;
        throw new Error(message);
      }
      events.push({ id, type: event.type, payload: event.payload });
    },
  });

  const binding = {
    async create(options: { id?: string; params?: unknown }) {
      if (failure !== null) {
        const message = failure;
        failure = null;
        throw new Error(message);
      }
      const id = options.id ?? randomUUID();
      created.push({ id, params: options.params });
      statuses.set(id, { status: "queued" });
      return instance(id);
    },
    async get(id: string) {
      read.push(id);
      return instance(id);
    },
  } as unknown as Workflow;

  return {
    created,
    read,
    terminated,
    events,
    failNextCreate: (message) => {
      failure = message;
    },
    failNextSendEvent: (message) => {
      sendFailure = message;
    },
    setStatus: (id, status) => statuses.set(id, status),
    binding,
  };
}

export type MemoryD1 = {
  /** `orgId:userId` → role, mirroring the auth database's `member` table. */
  members: Map<string, string>;
  addMember: (orgId: string, userId: string, role: string) => void;
  setRole: (orgId: string, userId: string, role: string) => void;
  removeMember: (orgId: string, userId: string) => void;
  binding: D1Database;
};

/**
 * An in-memory stand-in for the auth D1 binding.
 *
 * The Node suite has no D1, and the queue consumer only asks one question of
 * it: what is this person's current role in this company? The fake answers that
 * question from a map, so a test can remove or demote a member between queueing
 * an import and consuming it.
 */
export function memoryD1(): MemoryD1 {
  const members = new Map<string, string>();
  const key = (orgId: string, userId: string) => `${orgId}:${userId}`;

  const binding = {
    prepare(sql: string) {
      if (!/FROM "member"/i.test(sql)) {
        throw new Error(`memoryD1 does not implement this query: ${sql}`);
      }
      const statement = {
        values: [] as unknown[],
        bind(...values: unknown[]) {
          statement.values = values;
          return statement;
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          const [orgId, userId] = statement.values.map(String);
          const role = members.get(key(orgId ?? "", userId ?? ""));
          return role === undefined ? null : ({ role } as T);
        },
      };
      return statement;
    },
  } as unknown as D1Database;

  return {
    members,
    addMember: (orgId, userId, role) => members.set(key(orgId, userId), role),
    setRole: (orgId, userId, role) => members.set(key(orgId, userId), role),
    removeMember: (orgId, userId) => members.delete(key(orgId, userId)),
    binding,
  };
}

export type ToolResult = {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
};

export type ToolHandler = (args: Record<string, unknown>, ctx?: unknown) => Promise<ToolResult>;
type RequestHandler = (params: Record<string, unknown>, ctx?: unknown) => Promise<unknown>;
const capturedRequests = new WeakMap<Map<string, ToolHandler>, Map<string, RequestHandler>>();

/**
 * Capture the handlers of the real registration functions without a transport.
 *
 * This runs the tool code itself, including its tenant database calls and error
 * mapping. Input validation normally happens in the SDK's transport layer, so
 * every call passes the fields the schema would have filled in.
 */
export function captureTools(
  register: (server: unknown) => void,
): Map<string, ToolHandler> {
  const handlers = new Map<string, ToolHandler>();
  const requests = new Map<string, RequestHandler>();
  const server = {
    server: {
      registerCapabilities(): void {},
      setRequestHandler(method: string, _config: unknown, handler: RequestHandler): void {
        requests.set(method, handler);
      },
    },
    registerTool(
      name: string,
      _config: unknown,
      handler: ToolHandler,
    ): void {
      handlers.set(name, handler);
    },
  };
  register(server);
  capturedRequests.set(handlers, requests);
  return handlers;
}

/** Run one captured tool handler and fail loudly if it was never registered. */
export async function callTool(
  handlers: Map<string, ToolHandler>,
  name: string,
  args: Record<string, unknown> = {},
  ctx?: unknown,
): Promise<ToolResult> {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`Tool "${name}" was not registered.`);
  return handler(args, ctx);
}

/** Run a captured low-level MCP request handler, such as tasks/get or tasks/cancel. */
export async function callRequest(
  handlers: Map<string, ToolHandler>,
  method: string,
  params: Record<string, unknown>,
  ctx?: unknown,
): Promise<unknown> {
  const handler = capturedRequests.get(handlers)?.get(method);
  if (!handler) throw new Error(`Request handler "${method}" was not registered.`);
  return handler(params, ctx);
}

/** Everything a tool returned, as one string, for marker checks. */
export function resultText(result: ToolResult): string {
  return JSON.stringify(result);
}

/**
 * A stand-in for the user's Durable Object in Node tests, which have no Workers
 * runtime. Write tools always pass the rate limit and there is never a draft,
 * so these tests exercise the database and tenant code they are about.
 */
export function allowAllUserState(): DurableObjectStub<UserState> {
  const stub = {
    async checkWrite() {
      return { allowed: true, remaining: 1_000, retryAfterSeconds: 0 };
    },
    async checkToolCall() {
      return { allowed: true, remaining: 1_000, retryAfterSeconds: 0 };
    },
    async readDraft() {
      return { draft: null, lastSubmission: null };
    },
    async addToDraft() {
      return { ok: false, message: "No draft in this test." };
    },
    async clearDraft() {
      return { cleared: false };
    },
    async completeSubmit() {
      return { cleared: false, draftChanged: false };
    },
  };
  return stub as unknown as DurableObjectStub<UserState>;
}

/** Read rows for one company through a connector connection. */
export async function rowsForTenant<T extends Record<string, unknown>>(
  connectionString: string,
  orgId: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withPostgresClient(connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows } = await client.query<T>(sql, params);
      await client.query("COMMIT");
      return rows;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}
