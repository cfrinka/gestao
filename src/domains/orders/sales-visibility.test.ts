import { describe, expect, it } from "vitest";
import { seesSalesHistory, visibleSalesRange } from "./sales-visibility";

describe("seesSalesHistory", () => {
  it("is for the administrator and the read-only auditor only", () => {
    expect(seesSalesHistory("ADMIN")).toBe(true);
    expect(seesSalesHistory("AUDITOR")).toBe(true);
    expect(seesSalesHistory("CASHIER")).toBe(false);
    expect(seesSalesHistory("SYSTEM")).toBe(false);
    expect(seesSalesHistory(undefined)).toBe(false);
  });
});

describe("visibleSalesRange", () => {
  const asked = { startDate: new Date("2026-11-01T03:00:00.000Z"), endDate: new Date("2026-12-01T02:59:59.999Z") };

  it("follows the store's day in Brasília, not UTC", () => {
    // 01:00 UTC on 1 Dec is still 30 Nov at 22:00 in the store.
    expect(visibleSalesRange("CASHIER", asked, new Date("2026-12-01T01:00:00.000Z"))).toEqual({
      startDate: new Date("2026-11-30T03:00:00.000Z"),
      endDate: new Date("2026-12-01T02:59:59.999Z"),
    });
    // 03:00 UTC is midnight: the new day starts.
    expect(visibleSalesRange("CASHIER", asked, new Date("2026-12-01T03:00:00.000Z"))).toEqual({
      startDate: new Date("2026-12-01T03:00:00.000Z"),
      endDate: new Date("2026-12-02T02:59:59.999Z"),
    });
  });

  it("leaves an administrator's range as asked, open ends included", () => {
    expect(visibleSalesRange("ADMIN", asked)).toEqual(asked);
    expect(visibleSalesRange("AUDITOR", {})).toEqual({ startDate: undefined, endDate: undefined });
  });
});
