import { describe, expect, it } from "vitest";
import { runOrdersWithAuthority } from "../src/import-consumer";
import { mayImportOrders } from "../src/import-commands";

describe("queued imports recheck authority before every order", () => {
  for (const change of ["removed", "demoted"] as const) {
    it(`stops the next order when the actor is ${change} mid-run`, async () => {
      const orders = ["first", "second", "third"];
      let role: string | null = "admin";
      const written: string[] = [];
      const result = await runOrdersWithAuthority(
        orders,
        async () => role !== null && mayImportOrders(role),
        async (order) => {
          written.push(order);
          role = change === "removed" ? null : "viewer";
        },
      );
      expect(written).toEqual(["first"]);
      expect(result).toEqual({ processed: 1, refusedAt: 1 });
    });
  }
});
