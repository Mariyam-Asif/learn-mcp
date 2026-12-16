import { z } from "zod";
import { CREATABLE_ORDER_STATUSES, type CreatableOrderStatus } from "./order-commands";

/**
 * Read the CSV a person hands to `bulk_import_orders`.
 *
 * Everything here is pure: no database, no queue, no Worker runtime. The rules
 * that decide what a CSV means (its header, its limits, one row per order line)
 * live in one place that can be tested on its own, and the tool handler is left
 * with the two things only it can do: write the import row and queue messages.
 */

/** The header a CSV must carry, in this order. */
export const IMPORT_CSV_COLUMNS = [
  "external_ref",
  "customer_email",
  "ordered_at",
  "status",
  "product_name",
  "quantity",
] as const;

/** The header exactly as the tool description shows it. */
export const IMPORT_CSV_HEADER = IMPORT_CSV_COLUMNS.join(",");

/** The most data rows one call may carry; the CSV travels through the model's context. */
export const MAX_IMPORT_ROWS = 2_000;

/** The most bytes of CSV text one call may carry. */
export const MAX_IMPORT_BYTES = 200_000;

/** How many order lines one queue message carries, so each message stays one short transaction. */
export const MAX_ROWS_PER_MESSAGE = 50;

const MAX_NAME_LENGTH = 120;
const MAX_EMAIL_LENGTH = 320;
const MAX_QUANTITY = 100_000;
const MAX_REPORTED_PROBLEMS = 10;

const email = z.email().max(MAX_EMAIL_LENGTH);

/** One order line from the file, with the line it came from. */
export type ImportLine = {
  productName: string;
  quantity: number;
  /** The CSV line this value was read from, so a failure can cite the line. */
  sourceLine: number;
};

/** One order from the file: every CSV row sharing an `external_ref`. */
export type ImportOrder = {
  ref: string;
  customerEmail: string;
  orderedAt: string;
  status: CreatableOrderStatus;
  lines: ImportLine[];
};

/** What the file said, once it passes every structural check. */
export type ParsedImport = {
  orders: ImportOrder[];
  /** Data rows, header excluded. */
  rowCount: number;
};

/** A problem the model can fix by changing the file and calling again. */
export class ImportValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportValidationError";
  }
}

type CsvRecord = {
  fields: string[];
  /** The line the record starts on, counting a header as line 1. */
  line: number;
};

/**
 * Split CSV text into records, honouring quoted values.
 *
 * A hand-rolled reader is enough here: the input is a small file a person pastes
 * into a chat, and the alternative (declaring a CSV dependency) would add a
 * library to teach one function. It follows the usual rules: commas separate
 * values, a double quote starts a quoted value, `""` inside one is a literal
 * quote, and CRLF is accepted. Values keep the line they started on so errors
 * can name the line a person sees in an editor.
 */
function parseCsvRecords(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  let recordLine = 1;

  const endRecord = () => {
    fields.push(field);
    field = "";
    // A blank line is not a record; a spreadsheet export often ends with one.
    if (!(fields.length === 1 && fields[0] === "")) {
      records.push({ fields, line: recordLine });
    }
    fields = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        if (char === "\n") line += 1;
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === ",") {
      fields.push(field);
      field = "";
      continue;
    }
    if (char === "\r") continue;
    if (char === "\n") {
      endRecord();
      line += 1;
      recordLine = line;
      continue;
    }
    field += char;
  }

  if (quoted) {
    throw new ImportValidationError(
      `The CSV is not valid: the quoted value starting on line ${recordLine} is never closed. ` +
        "Fix the quotes and call bulk_import_orders again.",
    );
  }
  // Text that does not end with a newline still has one last record.
  if (field !== "" || fields.length > 0) endRecord();
  return records;
}

/** True for a real calendar date written as YYYY-MM-DD (2026-02-30 is not one). */
function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Parse and check a CSV, then group its rows into orders.
 *
 * All or nothing: one bad row refuses the whole file, because a partly imported
 * file is harder to explain than a file that was never queued. Lookups that
 * need the database (does this customer or product exist?) cannot happen here;
 * the consumer records those per row.
 */
export function parseOrderImport(csv: string): ParsedImport {
  // A byte-order mark is common in spreadsheet exports and is not part of any value.
  const text = csv.replace(/^\uFEFF/, "");

  // Size before anything else, so an oversized file fails for being oversized
  // rather than for whichever rule its first line trips.
  const byteCount = new TextEncoder().encode(text).length;
  if (byteCount > MAX_IMPORT_BYTES) {
    throw new ImportValidationError(
      `The CSV is ${byteCount.toLocaleString("en-US")} bytes; one call accepts at most ` +
        `${MAX_IMPORT_BYTES.toLocaleString("en-US")} bytes. Split the file into smaller parts and import them one at a time.`,
    );
  }

  const records = parseCsvRecords(text);
  if (records.length === 0) {
    throw new ImportValidationError(
      `The CSV is empty. The first line must be the header: ${IMPORT_CSV_HEADER}`,
    );
  }

  const header = records[0]!;
  const receivedHeader = header.fields.map((name) => name.trim().toLowerCase()).join(",");
  if (receivedHeader !== IMPORT_CSV_HEADER) {
    throw new ImportValidationError(
      `The header must name these columns in this order, on line 1: ${IMPORT_CSV_HEADER}. ` +
        (receivedHeader === ""
          ? "The first line is empty."
          : `Received: ${header.fields.map((name) => name.trim()).join(",")}`),
    );
  }

  const dataRows = records.slice(1);
  if (dataRows.length === 0) {
    throw new ImportValidationError(
      "The CSV has a header but no data rows. Add at least one order line and call bulk_import_orders again.",
    );
  }
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new ImportValidationError(
      `The CSV has ${dataRows.length.toLocaleString("en-US")} data rows; one call accepts at most ` +
        `${MAX_IMPORT_ROWS.toLocaleString("en-US")}. Split the file into smaller parts and import them one at a time.`,
    );
  }

  const problems: string[] = [];
  const orders = new Map<string, ImportOrder>();

  for (const record of dataRows) {
    const line = record.line;
    if (record.fields.length !== IMPORT_CSV_COLUMNS.length) {
      problems.push(
        `line ${line}: expected ${IMPORT_CSV_COLUMNS.length} values, found ${record.fields.length}`,
      );
      continue;
    }

    const [ref, customerEmail, orderedAt, status, productName, quantityText] = record.fields
      .map((value) => value.trim()) as [string, string, string, string, string, string];

    const reasons: string[] = [];
    if (ref.length === 0 || ref.length > MAX_NAME_LENGTH) {
      reasons.push(`external_ref must be 1 to ${MAX_NAME_LENGTH} characters`);
    }
    if (!email.safeParse(customerEmail).success) {
      reasons.push(`customer_email "${customerEmail}" is not a valid email address`);
    }
    if (!isIsoDate(orderedAt)) {
      reasons.push(`ordered_at must be a real date as YYYY-MM-DD; found "${orderedAt}"`);
    }
    if (!(CREATABLE_ORDER_STATUSES as readonly string[]).includes(status)) {
      reasons.push(`status must be ${CREATABLE_ORDER_STATUSES.join(" or ")}; found "${status}"`);
    }
    if (productName.length === 0 || productName.length > MAX_NAME_LENGTH) {
      reasons.push(`product_name must be 1 to ${MAX_NAME_LENGTH} characters`);
    }

    let quantity = 0;
    if (!/^\d+$/.test(quantityText)) {
      reasons.push(`quantity must be a whole number; found "${quantityText}"`);
    } else {
      quantity = Number(quantityText);
      if (quantity < 1 || quantity > MAX_QUANTITY) {
        reasons.push(`quantity must be between 1 and ${MAX_QUANTITY}; found ${quantity}`);
      }
    }

    if (reasons.length > 0) {
      problems.push(`line ${line}: ${reasons.join("; ")}`);
      continue;
    }

    const existing = orders.get(ref);
    if (!existing) {
      orders.set(ref, {
        ref,
        customerEmail,
        orderedAt,
        status: status as CreatableOrderStatus,
        lines: [{ productName, quantity, sourceLine: line }],
      });
      continue;
    }

    // Rows sharing a reference are one order, so the header values must agree.
    // Disagreeing rows are almost always two orders that share a customer
    // reference by mistake, and guessing which value to keep would be worse
    // than saying so.
    const firstLine = existing.lines[0]!.sourceLine;
    if (
      existing.customerEmail.toLowerCase() !== customerEmail.toLowerCase() ||
      existing.orderedAt !== orderedAt ||
      existing.status !== status
    ) {
      problems.push(
        `line ${line}: external_ref "${ref}" already appears on line ${firstLine} with a different ` +
          "customer_email, ordered_at or status; one order must keep those the same",
      );
      continue;
    }

    if (existing.lines.some((orderLine) => orderLine.productName === productName)) {
      problems.push(
        `line ${line}: product "${productName}" appears twice in order "${ref}"; ` +
          "combine the two quantities into one row",
      );
      continue;
    }

    existing.lines.push({ productName, quantity, sourceLine: line });
  }

  if (problems.length > 0) {
    const shown = problems.slice(0, MAX_REPORTED_PROBLEMS);
    const hidden = problems.length - shown.length;
    throw new ImportValidationError(
      `The CSV has ${problems.length} problem(s); nothing was queued.\n` +
        shown.map((problem) => `- ${problem}`).join("\n") +
        (hidden > 0 ? `\n- and ${hidden} more` : "") +
        "\nFix the file and call bulk_import_orders again.",
    );
  }

  return { orders: [...orders.values()], rowCount: dataRows.length };
}

/** One queue message's worth of whole orders. */
export type ImportBatch = {
  orders: ImportOrder[];
  /** Order lines in the batch, the number the consumer will write. */
  rowCount: number;
};

/**
 * Pack whole orders into messages of at most `maxRows` order lines.
 *
 * An order and its lines are written in one transaction, so a message never
 * carries half an order: a retry either finds the whole order or none of it. An
 * order larger than the target travels alone rather than being split.
 */
export function packImportBatches(
  orders: ImportOrder[],
  maxRows: number = MAX_ROWS_PER_MESSAGE,
): ImportBatch[] {
  const batches: ImportBatch[] = [];
  let current: ImportBatch = { orders: [], rowCount: 0 };

  for (const order of orders) {
    if (current.orders.length > 0 && current.rowCount + order.lines.length > maxRows) {
      batches.push(current);
      current = { orders: [], rowCount: 0 };
    }
    current.orders.push(order);
    current.rowCount += order.lines.length;
  }

  if (current.orders.length > 0) batches.push(current);
  return batches;
}
