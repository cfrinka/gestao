import { describe, expect, it, vi } from "vitest";

// The real sender and the settings store are swapped out through the deps argument; these mocks
// only keep the default deps from loading Firestore and nodemailer.
vi.mock("@/domains/settings/settings-db", () => ({ getClosingReportEmails: vi.fn() }));

import { closingReportMessage, emailClosingReport, type ClosingEmailDeps } from "./closing-report-email";
import type { ClosingReportData } from "@/lib/export/closing-report-pdf";
import { MailerNotConfiguredError, type MailMessage } from "@/lib/mailer";

// Closed at 22:30 on 20 Dec in Brasília, which is already the 21st in UTC.
const report = (overrides: Partial<ClosingReportData["register"]> = {}): ClosingReportData => ({
  register: {
    userName: "Maria Eduarda",
    openedAt: new Date("2026-12-20T12:00:00.000Z"),
    closedAt: new Date("2026-12-21T01:30:00.000Z"),
    openingBalance: 100,
    closingBalance: 145,
    totalSales: 140,
    totalCash: 50,
    totalDebit: 50,
    totalCredit: 0,
    totalPix: 40,
    salesCount: 2,
    expectedCash: 150,
    cashDifference: -5,
    differenceNote: "Troco a mais",
    ...overrides,
  },
  orders: [
    { totalAmount: 50, payments: [{ method: "DINHEIRO", amount: 50 }], createdAt: new Date("2026-12-20T15:00:00.000Z") },
    {
      totalAmount: 90,
      payments: [],
      isPaidLater: true,
      downPayments: [{ method: "DEBITO", amount: 50 }],
      clientName: "Ana",
      createdAt: new Date("2026-12-20T18:00:00.000Z"),
    },
  ],
});

function deps(overrides: Partial<ClosingEmailDeps> = {}) {
  const send = vi.fn(async (_message: MailMessage) => undefined);
  return {
    send,
    deps: {
      getRecipients: async () => ["dona@loja.com", "contador@loja.com"],
      isConfigured: () => true,
      send,
      ...overrides,
    } satisfies ClosingEmailDeps,
  };
}

describe("emailClosingReport", () => {
  it("sends one e-mail to every address, with the report attached as a PDF", async () => {
    const { send, deps: d } = deps();
    expect(await emailClosingReport(report(), d)).toEqual({ status: "sent", recipients: 2 });

    const message = send.mock.calls[0][0];
    expect(message.to).toEqual(["dona@loja.com", "contador@loja.com"]);
    expect(message.subject).toBe("Fechamento de caixa · Maria Eduarda · 20/12/2026");
    expect(message.attachments).toHaveLength(1);
    expect(message.attachments![0]).toMatchObject({ filename: "fechamento-caixa-2026-12-20.pdf", contentType: "application/pdf" });
    expect(message.attachments![0].content.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("does nothing when no address is set", async () => {
    const { send, deps: d } = deps({ getRecipients: async () => [] });
    expect(await emailClosingReport(report(), d)).toEqual({ status: "skipped" });
    expect(send).not.toHaveBeenCalled();
  });

  it("says so when addresses are set but the server has no SMTP", async () => {
    const { send, deps: d } = deps({ isConfigured: () => false });
    expect(await emailClosingReport(report(), d)).toEqual({
      status: "failed",
      recipients: 2,
      error: "O envio de e-mail não está configurado no servidor.",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("reports a refused login or a dead server without throwing", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const login = Object.assign(new Error("Invalid login"), { code: "EAUTH" });
    const timeout = Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });

    const refused = await emailClosingReport(report(), deps({ send: vi.fn().mockRejectedValue(login) }).deps);
    expect(refused).toMatchObject({ status: "failed", error: expect.stringContaining("recusou o login") });

    const dead = await emailClosingReport(report(), deps({ send: vi.fn().mockRejectedValue(timeout) }).deps);
    expect(dead).toMatchObject({ status: "failed", error: "Sem conexão com o servidor de e-mail." });

    const notConfigured = await emailClosingReport(
      report(),
      deps({ send: vi.fn().mockRejectedValue(new MailerNotConfiguredError()) }).deps
    );
    expect(notConfigured).toMatchObject({ status: "failed", error: "O envio de e-mail não está configurado no servidor." });

    const noSettings = await emailClosingReport(report(), deps({ getRecipients: vi.fn().mockRejectedValue(new Error("x")) }).deps);
    expect(noSettings).toEqual({ status: "failed", recipients: 0, error: "Não foi possível enviar o e-mail." });
    quiet.mockRestore();
  });
});

describe("closingReportMessage", () => {
  it("sums the closing up in the body, in Brasília time", () => {
    const { text } = closingReportMessage(report(), ["dona@loja.com"]);
    expect(text).toContain("Fechamento de caixa de Maria Eduarda.");
    expect(text).toContain("Abertura: 20/12/2026, 09:00 · Fechamento: 20/12/2026, 22:30");
    expect(text).toContain("Total em vendas: R$\u00a0140,00 (2 vendas)");
    expect(text).toContain("Fiado: R$\u00a040,00");
    expect(text).toContain("Saldo esperado: R$\u00a0150,00");
    expect(text).toContain("Diferença: -R$\u00a05,00");
    expect(text).toContain("Motivo da diferença: Troco a mais");
  });

  it("leaves the reason out when there is none", () => {
    const { text } = closingReportMessage(report({ differenceNote: undefined, cashDifference: 0 }), ["a@b.com"]);
    expect(text).not.toContain("Motivo");
  });
});
