import { describe, expect, it } from "vitest";
import { MAX_CLOSING_REPORT_EMAILS, parseClosingReportEmails } from "./closing-report-emails";

describe("parseClosingReportEmails", () => {
  it("trims, lower-cases and drops repeats and blank lines", () => {
    expect(parseClosingReportEmails([" Dona@Loja.com ", "contador@loja.com", "dona@loja.com", ""])).toEqual({
      ok: true,
      value: ["dona@loja.com", "contador@loja.com"],
    });
  });

  it("accepts an empty list: nobody gets the copy", () => {
    expect(parseClosingReportEmails([])).toEqual({ ok: true, value: [] });
  });

  it("refuses the whole list when one entry is not an e-mail address", () => {
    expect(parseClosingReportEmails(["dona@loja.com", "contador"])).toEqual({ ok: false, error: "E-mail inválido: contador" });
    expect(parseClosingReportEmails("dona@loja.com")).toMatchObject({ ok: false });
  });

  it(`stops at ${MAX_CLOSING_REPORT_EMAILS} addresses`, () => {
    const many = Array.from({ length: MAX_CLOSING_REPORT_EMAILS + 1 }, (_, i) => `pessoa${i}@loja.com`);
    expect(parseClosingReportEmails(many)).toMatchObject({ ok: false });
    expect(parseClosingReportEmails(many.slice(1))).toMatchObject({ ok: true });
  });
});
