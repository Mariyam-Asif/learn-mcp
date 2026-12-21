import { describe, expect, it } from "vitest";
import { describeCallError } from "../widgets/shared/errors";

describe("widget errors: reading a rejected tool call", () => {
  it("keeps the server's message from an Error", () => {
    expect(
      describeCallError(new Error("No matching customer was found in this company. Check the email and retry.")),
    ).toBe("No matching customer was found in this company. Check the email and retry.");
  });

  it("reads the tool result a host wrapped in a protocol error", () => {
    const wrapped = Object.assign(new Error("Tool call failed"), {
      data: {
        content: [
          { type: "text", text: "No matching product was found in this company." },
          { type: "image", data: "ignored" },
        ],
      },
    });

    expect(describeCallError(wrapped)).toBe(
      "Tool call failed No matching product was found in this company.",
    );
  });

  it("reads a plain string and an error cause", () => {
    expect(describeCallError("Request timed out.")).toBe("Request timed out.");
    expect(describeCallError(new Error("Call failed", { cause: new Error("HTTP 504") }))).toBe(
      "Call failed HTTP 504",
    );
  });

  it("does not repeat the same sentence twice", () => {
    const repeated = Object.assign(new Error("No matching customer was found."), {
      data: { message: "No matching customer was found." },
    });

    expect(describeCallError(repeated)).toBe("No matching customer was found.");
  });

  it("always says something, even when the host sends nothing", () => {
    expect(describeCallError(undefined)).toBe("The client gave no reason.");
    expect(describeCallError({})).toBe("The client gave no reason.");
    expect(describeCallError({ content: [] })).toBe("The client gave no reason.");
  });

  it("caps a long protocol message so the form stays readable", () => {
    const long = describeCallError(new Error("x".repeat(500)));

    expect(long.length).toBe(300);
    expect(long.endsWith("...")).toBe(true);
  });
});
