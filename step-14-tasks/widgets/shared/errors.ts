/**
 * Turn a rejected widget tool call into one short sentence a person can act on.
 *
 * Hosts disagree about how they report a failed `tools/call`: Claude rejects
 * with the server's own text, another host wraps the tool result in a protocol
 * error's `data`, a third sends a plain string. Reading every one of those
 * shapes means the widget shows the real problem ("No matching customer was
 * found in this company") instead of a generic "could not reach Stockroom".
 */
const MAX_LENGTH = 300;

export function describeCallError(error: unknown): string {
  // Deduplicate, because a host often repeats the same message in `message`
  // and `data`, and the same sentence twice reads like two problems.
  const parts = [...new Set(collect(error, new Set<unknown>()))];
  const text = parts.join(" ").replace(/\s+/g, " ").trim();
  if (text === "") return "The client gave no reason.";
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 3)}...` : text;
}

function collect(value: unknown, seen: Set<unknown>): string[] {
  // A host error may point back at itself (for example `cause`), so never walk
  // the same object twice.
  if (value === null || value === undefined || seen.has(value)) return [];
  seen.add(value);

  if (typeof value === "string") return value.trim() === "" ? [] : [value.trim()];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  if (typeof value !== "object") return [];

  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.message === "string") parts.push(...collect(record.message, seen));
  if (record.data !== undefined) parts.push(...collect(record.data, seen));
  if (record.cause !== undefined) parts.push(...collect(record.cause, seen));

  // A tool result carries its summary as text blocks, which is what the server
  // wrote for the person to read.
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (typeof block !== "object" || block === null) continue;
      const { type, text } = block as { type?: unknown; text?: unknown };
      if (type === "text" && typeof text === "string") parts.push(...collect(text, seen));
    }
  }
  return parts;
}
