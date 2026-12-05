import { Client } from "pg";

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
      message: error.message,
    });
  });
  return client;
}

/** Open a short-lived client for one operation and always close it. */
export async function withPostgresClient<T>(
  connectionString: string,
  operation: (client: Client) => Promise<T>,
): Promise<T> {
  const client = createPostgresClient(connectionString);
  try {
    await client.connect();
    return await operation(client);
  } finally {
    try {
      await client.end();
    } catch (error) {
      console.error("Could not close PostgreSQL client cleanly", {
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }
}
