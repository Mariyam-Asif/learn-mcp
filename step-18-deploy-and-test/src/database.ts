import { Client } from "pg";
import type { TenantScope } from "./tenant";
import { withDatabaseSpan } from "./telemetry";

/** Create one request-scoped PostgreSQL client and handle disconnect events. */
export function createPostgresClient(connectionString: string): Client {
  if (!connectionString.trim()) {
    throw new Error("DATABASE_URL is not configured.");
  }

  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    // Do not log connection strings or query parameters; the message is enough
    // to diagnose a dropped connection without exposing credentials.
    console.error("PostgreSQL client connection error", {
      failure: "database_connection_error",
    });
  });
  return client;
}

/** Open a short-lived client for one operation and always close it. */
export function withPostgresClient<T>(
  connectionString: string,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  return withDatabaseSpan("postgres_operation", async () => {
    const client = createPostgresClient(connectionString);
    try {
      await client.connect();
      return await operation(client);
    } finally {
      try {
        await client.end();
      } catch (error) {
        console.error("Could not close PostgreSQL client cleanly", {
          failure: "operation_failed",
        });
      }
    }
  });
}

/** Open a request-scoped client through the Worker’s Hyperdrive binding. */
export function withHyperdriveClient<T>(
  hyperdrive: Hyperdrive,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  return withPostgresClient(hyperdrive.connectionString, operation);
}

/**
 * Run an operation in one transaction, so a failure leaves no half-written
 * rows behind. The caller supplies the client and closes it afterwards.
 */
export async function withTransaction<T>(
  client: Client,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/**
 * Set the verified company for one transaction and run all business queries
 * inside it. The transaction-local setting is cleared automatically on commit
 * or rollback, including when Hyperdrive reuses the connection.
 */
export async function forTenant<T>(
  client: Client,
  ctx: TenantScope,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  return withTransaction(client, async (transaction) => {
    await transaction.query(
      "SELECT set_config('app.tenant_id', $1, true)",
      [ctx.orgId],
    );
    return operation(transaction);
  });
}
