import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import {
  buildClosingReportPdf,
  closingCashDifference,
  closingExpectedCash,
  closingFiadoTotal,
  closingReportFileName,
  type ClosingReportData,
} from "@/lib/export/closing-report-pdf";
import { getClosingReportEmails } from "@/domains/settings/settings-db";
import { MailerNotConfiguredError, describeMailError, mailerConfigured, sendMail, type MailMessage } from "@/lib/mailer";
import { STORE_TIME_ZONE, formatStoreDate } from "@/lib/dates";
import { formatCurrency } from "@/lib/utils";

/** What happened to the copy of a closing report sent by e-mail; shown to whoever closed. */
export type ClosingEmailResult =
  | { status: "sent"; recipients: number }
  | { status: "skipped" }
  | { status: "failed"; recipients: number; error: string };

export interface ClosingEmailDeps {
  getRecipients: () => Promise<string[]>;
  isConfigured: () => boolean;
  send: (message: MailMessage) => Promise<void>;
}

const defaultDeps: ClosingEmailDeps = {
  getRecipients: getClosingReportEmails,
  isConfigured: mailerConfigured,
  send: sendMail,
};

const storeDateTime = (value: Date | string) =>
  new Date(value).toLocaleString("pt-BR", { timeZone: STORE_TIME_ZONE, dateStyle: "short", timeStyle: "short" });

/** The e-mail itself: the closing at a glance in the body, the full report as the PDF the PDV saves. */
export function closingReportMessage(data: ClosingReportData, to: string[]): MailMessage {
  const { register, orders } = data;
  const closedAt = register.closedAt ? new Date(register.closedAt) : new Date();
  const pdf = Buffer.from(buildClosingReportPdf({ jsPDF, autoTable }, data).output("arraybuffer"));

  const text = [
    `Fechamento de caixa de ${register.userName}.`,
    `Abertura: ${storeDateTime(register.openedAt)} · Fechamento: ${storeDateTime(closedAt)}`,
    "",
    `Total em vendas: ${formatCurrency(register.totalSales)} (${register.salesCount} ${register.salesCount === 1 ? "venda" : "vendas"})`,
    `Dinheiro: ${formatCurrency(register.totalCash)}`,
    `Débito: ${formatCurrency(register.totalDebit)}`,
    `Crédito: ${formatCurrency(register.totalCredit)}`,
    `PIX: ${formatCurrency(register.totalPix)}`,
    `Fiado: ${formatCurrency(closingFiadoTotal(orders))}`,
    "",
    `Saldo final informado: ${formatCurrency(register.closingBalance || 0)}`,
    `Saldo esperado: ${formatCurrency(closingExpectedCash(register))}`,
    `Diferença: ${formatCurrency(closingCashDifference(register))}`,
    ...(register.differenceNote ? [`Motivo da diferença: ${register.differenceNote}`] : []),
    "",
    "O relatório completo está no PDF em anexo.",
  ].join("\n");

  return {
    to,
    subject: `Fechamento de caixa · ${register.userName} · ${formatStoreDate(closedAt)}`,
    text,
    attachments: [{ filename: closingReportFileName(register), content: pdf, contentType: "application/pdf" }],
  };
}

/**
 * Sends a copy of a closing report to the addresses the administrators set. Never throws: the
 * register is already closed, and a mail problem must not look like a failed closing.
 */
export async function emailClosingReport(
  data: ClosingReportData,
  deps: ClosingEmailDeps = defaultDeps
): Promise<ClosingEmailResult> {
  let recipients: string[] = [];
  try {
    recipients = await deps.getRecipients();
    if (recipients.length === 0) return { status: "skipped" };
    if (!deps.isConfigured()) throw new MailerNotConfiguredError();

    await deps.send(closingReportMessage(data, recipients));
    return { status: "sent", recipients: recipients.length };
  } catch (error) {
    console.error("Closing report e-mail failed:", error);
    return { status: "failed", recipients: recipients.length, error: describeMailError(error) };
  }
}
