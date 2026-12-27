import { describe, expect, it } from "vitest";
import {
  ImportValidationError,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  IMPORT_CSV_HEADER,
  packImportBatches,
  parseOrderImport,
  type ImportOrder,
} from "../src/import-csv";

const HEADER = "external_ref,customer_email,ordered_at,status,product_name,quantity";

function csv(...rows: string[]): string {
  return [HEADER, ...rows].join("\n");
}

function failureOf(parse: () => unknown): string {
  try {
    parse();
  } catch (error) {
    if (error instanceof ImportValidationError) return error.message;
    throw error;
  }
  throw new Error("Expected the CSV to be refused, but it was accepted.");
}

describe("bulk import CSV parsing", () => {
  it("groups rows that share an external_ref into one order and counts lines", () => {
    const parsed = parseOrderImport(csv(
      "PO-1,ana@example.com,2026-11-02,pending,Desk lamp,2",
      "PO-1,ana@example.com,2026-11-02,pending,Chair mat,1",
      "PO-2,bo@example.com,2026-11-03,paid,Desk lamp,4",
    ));

    expect(parsed.rowCount).toBe(3);
    expect(parsed.orders).toHaveLength(2);
    expect(parsed.orders[0]).toEqual({
      ref: "PO-1",
      customerEmail: "ana@example.com",
      orderedAt: "2026-11-02",
      status: "pending",
      lines: [
        { productName: "Desk lamp", quantity: 2, sourceLine: 2 },
        { productName: "Chair mat", quantity: 1, sourceLine: 3 },
      ],
    });
    expect(parsed.orders[1]?.lines).toEqual([
      { productName: "Desk lamp", quantity: 4, sourceLine: 4 },
    ]);
  });

  it("reads quoted values, escaped quotes, CRLF and a byte-order mark", () => {
    const text =
      "\uFEFF" + HEADER + "\r\n" +
      'PO-9,ana@example.com,2026-11-02,pending,"Lamp, large",2\r\n' +
      'PO-9,ana@example.com,2026-11-02,pending,"The ""A"" frame",1\r\n';

    const parsed = parseOrderImport(text);
    expect(parsed.orders[0]?.lines.map((line) => line.productName)).toEqual([
      "Lamp, large",
      'The "A" frame',
    ]);
  });

  it("accepts a file whose last line has no newline and ignores a trailing blank line", () => {
    const noNewline = parseOrderImport(csv("PO-1,ana@example.com,2026-11-02,pending,Desk lamp,2"));
    expect(noNewline.rowCount).toBe(1);

    const blankEnd = parseOrderImport(csv("PO-1,ana@example.com,2026-11-02,pending,Desk lamp,2") + "\n");
    expect(blankEnd.rowCount).toBe(1);
  });

  it("refuses a header that is not exactly the expected one", () => {
    const message = failureOf(() =>
      parseOrderImport("Order,Email,Date,Status,Product,Qty\nPO-1,ana@example.com,2026-11-02,pending,Lamp,2"),
    );
    expect(message).toContain(IMPORT_CSV_HEADER);
    expect(message).toContain("The received header was not echoed for privacy.");
  });

  it("refuses a header with no data rows", () => {
    expect(failureOf(() => parseOrderImport(HEADER))).toContain("no data rows");
  });

  it("reports every bad row by line number and queues nothing", () => {
    const message = failureOf(() => parseOrderImport(csv(
      "PO-1,not-an-email,2026-11-02,pending,Desk lamp,2",
      "PO-2,bo@example.com,2026-02-30,pending,Desk lamp,2",
      "PO-3,bo@example.com,2026-11-02,shipped,Desk lamp,2",
      "PO-4,bo@example.com,2026-11-02,pending,Desk lamp,0",
    )));

    expect(message).toContain("4 problem(s)");
    expect(message).toContain("line 2: customer_email must be a valid email address");
    expect(message).toContain("line 3: ordered_at must be a real date as YYYY-MM-DD");
    expect(message).toContain("line 4: status must be pending or paid");
    expect(message).toContain("line 5: quantity must be between 1 and 100000");
    expect(message).not.toContain("not-an-email");
    expect(message).not.toContain("2026-02-30");
    expect(message).not.toContain("shipped");
  });

  it("does not echo private CSV field values in validation errors", () => {
    const sentinel = "private-token-like-value-123456";
    const message = failureOf(() => parseOrderImport(csv(
      `PO-1,${sentinel},2026-11-02,pending,Desk lamp,2`,
    )));
    expect(message).toContain("customer_email must be a valid email address");
    expect(message).not.toContain(sentinel);
  });

  it("refuses a row with the wrong number of values", () => {
    expect(failureOf(() => parseOrderImport(csv("PO-1,ana@example.com,2026-11-02,pending,Desk lamp"))))
      .toContain("line 2: expected 6 values, found 5");
  });

  it("refuses rows that share a reference but disagree about the order", () => {
    const message = failureOf(() => parseOrderImport(csv(
      "PO-1,ana@example.com,2026-11-02,pending,Desk lamp,2",
      "PO-1,ana@example.com,2026-11-03,pending,Chair mat,1",
    )));
    expect(message).toContain("the order reference already appears on line 2");
  });

  it("refuses the same product twice in one order and says how to fix it", () => {
    const message = failureOf(() => parseOrderImport(csv(
      "PO-1,ana@example.com,2026-11-02,pending,Desk lamp,2",
      "PO-1,ana@example.com,2026-11-02,pending,Desk lamp,3",
    )));
    expect(message).toContain("combine the two quantities into one row");
    expect(message).not.toContain("Desk lamp");
  });

  it("refuses an unclosed quoted value with the line it started on", () => {
    expect(failureOf(() => parseOrderImport(csv('PO-1,ana@example.com,2026-11-02,pending,"Desk lamp,2'))))
      .toContain("line 2");
  });

  it("refuses more rows than one call accepts", () => {
    const rows = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, index) =>
      `PO-${index},ana@example.com,2026-11-02,pending,Desk lamp,2`,
    );
    expect(failureOf(() => parseOrderImport(csv(...rows)))).toContain(
      `at most ${MAX_IMPORT_ROWS.toLocaleString("en-US")}`,
    );
  });

  it("refuses more bytes than one call accepts, before reading the header", () => {
    expect(failureOf(() => parseOrderImport("x".repeat(MAX_IMPORT_BYTES + 1)))).toContain(
      "one call accepts at most",
    );
  });
});

describe("packing import messages", () => {
  function order(ref: string, lineCount: number): ImportOrder {
    return {
      ref,
      customerEmail: "ana@example.com",
      orderedAt: "2026-11-02",
      status: "pending",
      lines: Array.from({ length: lineCount }, (_, index) => ({
        productName: `Product ${ref}-${index}`,
        quantity: 1,
        sourceLine: index + 2,
      })),
    };
  }

  it("keeps whole orders together and fills each message up to the row target", () => {
    // 20 + 20 = 40 rows, then 20 more would pass 50, so order 3 starts the next message.
    const batches = packImportBatches([order("A", 20), order("B", 20), order("C", 20)], 50);

    expect(batches.map((batch) => batch.orders.map((entry) => entry.ref))).toEqual([
      ["A", "B"],
      ["C"],
    ]);
    expect(batches.map((batch) => batch.rowCount)).toEqual([40, 20]);
  });

  it("sends an order larger than the target on its own rather than splitting it", () => {
    const batches = packImportBatches([order("BIG", 60), order("SMALL", 2)], 50);

    expect(batches).toHaveLength(2);
    expect(batches[0]?.orders.map((entry) => entry.ref)).toEqual(["BIG"]);
    expect(batches[0]?.rowCount).toBe(60);
    expect(batches[1]?.orders.map((entry) => entry.ref)).toEqual(["SMALL"]);
  });
});
