import { describe, expect, it } from "vitest";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { buildClosingReportPdf, closingFiadoTotal, closingReportFileName, type ClosingReportData } from "./closing-report-pdf";

const data: ClosingReportData = {
  register: {
    userName: "Maria Eduarda",
    // 09:00 and 22:30 in Brasília; the 21st already in UTC at closing.
    openedAt: "2026-12-20T12:00:00.000Z",
    closedAt: "2026-12-21T01:30:00.000Z",
    openingBalance: 100,
    closingBalance: 150,
    totalSales: 140,
    totalCash: 50,
    totalDebit: 50,
    totalCredit: 0,
    totalPix: 0,
    salesCount: 2,
  },
  orders: [
    { totalAmount: 50, payments: [{ method: "DINHEIRO", amount: 50 }], createdAt: "2026-12-20T15:00:00.000Z" },
    { totalAmount: 90, isPaidLater: true, downPayments: [{ method: "DEBITO", amount: 50 }], createdAt: "2026-12-20T18:05:09.000Z" },
  ],
};

// jsPDF writes text uncompressed, so the content stream can be searched as plain text.
const pdfText = (input: ClosingReportData) =>
  Buffer.from(buildClosingReportPdf({ jsPDF, autoTable }, input).output("arraybuffer")).toString("latin1");

describe("buildClosingReportPdf", () => {
  it("writes the dates and sale times in Brasília time, wherever it runs", () => {
    const text = pdfText(data);
    expect(text.startsWith("%PDF-")).toBe(true);
    expect(text).toContain("Abertura: 20/12/2026, 09:00:00");
    expect(text).toContain("Fechamento: 20/12/2026, 22:30:00");
    expect(text).toContain("15:05:09");
  });

  it("lists a split fiado sale as the part paid now plus the part on the account", () => {
    expect(pdfText(data)).toContain("DEBITO: R$");
    expect(closingFiadoTotal(data.orders)).toBe(40);
  });
});

describe("closingReportFileName", () => {
  it("is dated by the store day of the closing", () => {
    expect(closingReportFileName(data.register)).toBe("fechamento-caixa-2026-12-20.pdf");
  });
});
