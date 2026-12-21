import type { jsPDF as JsPdf } from "jspdf";
import type autoTableFn from "jspdf-autotable";
import { expectedRegisterCash, registerCashDifference } from "@/domains/cash-register/register-difference";
import { fiadoPortion } from "@/domains/orders/sales-summary";
import { STORE_TIME_ZONE, toStoreISODate } from "@/lib/dates";
import { formatCurrency } from "@/lib/utils";

/**
 * The register closing report as a PDF. The PDV saves it on the cashier's click, and the server
 * builds the same file to e-mail a copy at closing; each passes in its own jsPDF (the PDV loads
 * the library on demand). Dates come as Date (server) or ISO text (browser), and are written in
 * Brasília time either way: the server runs in UTC.
 */

type PaymentLine = { method: string; amount: number };

export interface ClosingReportRegister {
  userName: string;
  openedAt: Date | string;
  closedAt: Date | string | null;
  openingBalance: number;
  closingBalance: number | null;
  totalSales: number;
  totalCash: number;
  totalDebit: number;
  totalCredit: number;
  totalPix: number;
  totalCashSupply?: number;
  totalCashWithdrawal?: number;
  salesCount: number;
  totalExchangeDifferenceIn?: number;
  totalExchangeRefundOut?: number;
  exchangeDifferenceCount?: number;
  expectedCash?: number;
  cashDifference?: number;
  differenceNote?: string;
}

export interface ClosingReportOrder {
  totalAmount: number;
  payments?: PaymentLine[];
  createdAt: Date | string;
  isPaidLater?: boolean;
  downPayments?: PaymentLine[];
  clientName?: string;
  customProductTotal?: number;
}

export interface ClosingReportData {
  register: ClosingReportRegister;
  orders: ClosingReportOrder[];
}

interface PdfLibrary {
  jsPDF: typeof JsPdf;
  autoTable: typeof autoTableFn;
}

const storeDateTime = (value: Date | string) =>
  new Date(value).toLocaleString("pt-BR", { timeZone: STORE_TIME_ZONE });
const storeTimeWithSeconds = (value: Date | string) =>
  new Date(value).toLocaleTimeString("pt-BR", { timeZone: STORE_TIME_ZONE });

/** Only what went on clients' accounts: a fiado sale's down payment is already in the methods. */
export function closingFiadoTotal(orders: ClosingReportOrder[]): number {
  return orders.filter((order) => order.isPaidLater).reduce((sum, order) => sum + fiadoPortion(order), 0);
}

export function closingExpectedCash(register: ClosingReportRegister): number {
  return register.expectedCash ?? expectedRegisterCash(register);
}

export function closingCashDifference(register: ClosingReportRegister): number {
  return register.cashDifference ?? registerCashDifference(register, register.closingBalance || 0);
}

/** fechamento-caixa-AAAA-MM-DD.pdf, dated by the closing (store day). */
export function closingReportFileName(register: ClosingReportRegister): string {
  return `fechamento-caixa-${toStoreISODate(register.closedAt ? new Date(register.closedAt) : new Date())}.pdf`;
}

function paymentSummary(order: ClosingReportOrder): string {
  const line = (p: PaymentLine) => `${p.method}: ${formatCurrency(p.amount)}`;
  if (order.isPaidLater) {
    return [...(order.downPayments || []).map(line), `FIADO: ${formatCurrency(fiadoPortion(order))}`].join(", ");
  }
  return (order.payments || []).map(line).join(", ");
}

export function buildClosingReportPdf({ jsPDF, autoTable }: PdfLibrary, { register, orders }: ClosingReportData): JsPdf {
  const doc = new jsPDF();

  doc.setFontSize(20);
  doc.text("Relatório de Fechamento de Caixa", 14, 22);

  doc.setFontSize(10);
  doc.text(`Operador: ${register.userName}`, 14, 32);
  doc.text(`Abertura: ${storeDateTime(register.openedAt)}`, 14, 38);
  doc.text(`Fechamento: ${register.closedAt ? storeDateTime(register.closedAt) : "-"}`, 14, 44);

  doc.setFontSize(12);
  doc.text("Resumo do Caixa", 14, 56);

  const totalPersonalizado = orders.reduce((sum, order) => sum + (order.customProductTotal || 0), 0);

  autoTable(doc, {
    startY: 60,
    head: [["Descrição", "Valor"]],
    body: [
      ["Saldo Inicial", formatCurrency(register.openingBalance)],
      ["Total em Vendas", formatCurrency(register.totalSales)],
      ["Diferença de Troca (Entrada)", formatCurrency(register.totalExchangeDifferenceIn || 0)],
      ["Devolvido em Trocas (Dinheiro)", formatCurrency(register.totalExchangeRefundOut || 0)],
      ["Dinheiro", formatCurrency(register.totalCash)],
      ["Débito", formatCurrency(register.totalDebit)],
      ["Crédito", formatCurrency(register.totalCredit)],
      ["PIX", formatCurrency(register.totalPix)],
      ["Fiado", formatCurrency(closingFiadoTotal(orders))],
      ["Personalizado", formatCurrency(totalPersonalizado)],
      ["Quantidade de Vendas", String(register.salesCount)],
      ["Trocas com Diferença", String(register.exchangeDifferenceCount || 0)],
      ["Saldo Final Informado", formatCurrency(register.closingBalance || 0)],
      ["Saldo Esperado (Inicial + Dinheiro + Troco - Sangria)", formatCurrency(closingExpectedCash(register))],
      ["Diferença", formatCurrency(closingCashDifference(register))],
      ...(register.differenceNote ? [["Motivo da Diferença", register.differenceNote]] : []),
    ],
  });

  const finalY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 120;

  if (orders.length > 0) {
    doc.setFontSize(12);
    doc.text("Vendas Realizadas", 14, finalY + 10);

    autoTable(doc, {
      startY: finalY + 14,
      head: [["#", "Horário", "Valor", "Pagamento", "Cliente"]],
      body: orders.map((order, index) => [
        String(index + 1),
        storeTimeWithSeconds(order.createdAt),
        formatCurrency(order.totalAmount),
        paymentSummary(order),
        order.clientName || "-",
      ]),
    });
  }

  return doc;
}
