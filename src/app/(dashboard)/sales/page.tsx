"use client";

import { useState, useEffect } from "react";
import { apiGet, apiPatch, apiPost } from "@/lib/api-client";
import { adminAuthorizationErrorMessage, getAdminAuthorizationToken } from "@/lib/admin-authorization";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/components/ui/use-toast";
import { cn, formatCurrency, formatDate } from "@/lib/utils";
import { useAuth } from "@/contexts/auth-context";
import { downPaymentTotal, fiadoPortion, summarizeSales } from "@/domains/orders/sales-summary";
import { seesSalesHistory } from "@/domains/orders/sales-visibility";
import { Eye, FileSpreadsheet, Banknote, CreditCard, Smartphone, Printer } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { TotalsStrip } from "@/components/etiqueta/totals-strip";
import { PriceTag } from "@/components/etiqueta/price-tag";
import { addDaysISO, toStoreISODate, todayISO } from "@/lib/dates";
import { formatPhone, isValidPhone } from "@/lib/phone";

interface OrderItem {
  id: string;
  quantity: number;
  size?: string;
  unitPrice: number;
  totalRevenue: number;
  profit: number;
  product?: {
    name: string;
    sku: string;
  };
}

interface StoreSettings {
  storeName: string;
  address: string;
  phone: string;
  cnpj: string;
  footerMessage: string;
  exchangeDays: number;
  logoDataUrl: string;
}

interface PaymentMethod {
  method: "DINHEIRO" | "DEBITO" | "CREDITO" | "PIX";
  amount: number;
}

interface FiadoPayment {
  id: string;
  amount: number;
  method: PaymentMethod["method"];
  createdAt: string;
  /** Paid at the counter with the sale (its down payment), not later. */
  atSale?: boolean;
}

interface Order {
  id: string;
  createdAt: string;
  subtotal?: number;
  discount?: number;
  totalAmount: number;
  payments?: PaymentMethod[];
  items: OrderItem[];
  clientId?: string;
  clientName?: string;
  customerPhone?: string;
  isPaidLater?: boolean;
  /** Fiado sale: what was paid at the counter with it (the rest went on the account). */
  downPayments?: PaymentMethod[];
  amountPaid?: number;
  remainingAmount?: number;
  paymentHistory?: FiadoPayment[];
  paidAt?: string;
  isCancelled?: boolean;
  cancelledAt?: string;
  cancelledBy?: string;
  cancellationAuthorizedByName?: string;
  cancellationReason?: string;
  /** Not a sale: money received today against an older fiado sale (see fiado-payment.ts). */
  entryType?: "fiado_payment";
  relatedOrderId?: string;
}

export default function SalesPage() {
  const { toast } = useToast();
  const { userData } = useAuth();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [isEditingSale, setIsEditingSale] = useState(false);
  const [savingSaleEdit, setSavingSaleEdit] = useState(false);
  const [cancellingSale, setCancellingSale] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  // The approving administrator's own login, typed at whoever's session is open.
  const [cancelAdminEmail, setCancelAdminEmail] = useState("");
  const [cancelAdminPassword, setCancelAdminPassword] = useState("");
  const [editDiscount, setEditDiscount] = useState("0");
  const [editCustomerPhone, setEditCustomerPhone] = useState("");
  const [editPayments, setEditPayments] = useState<Record<PaymentMethod["method"], string>>({
    DINHEIRO: "0",
    DEBITO: "0",
    CREDITO: "0",
    PIX: "0",
  });
  // Opens on the last 30 days ("Tudo" is one tap away): loading every sale ever made by default
  // got slower with each one.
  const [startDate, setStartDate] = useState(() => addDaysISO(todayISO(), -29));
  const [endDate, setEndDate] = useState(() => todayISO());
  // Período da lista carregada de fato (os campos de data só valem depois de "Filtrar").
  const [appliedRange, setAppliedRange] = useState<{ startDate: string; endDate: string }>({
    startDate: "",
    endDate: "",
  });
  const [exporting, setExporting] = useState(false);
  const [storeSettings, setStoreSettings] = useState<StoreSettings>({
    storeName: "Gestão Loja",
    address: "",
    phone: "",
    cnpj: "",
    footerMessage: "Obrigado pela preferência!\nVolte sempre!",
    exchangeDays: 10,
    logoDataUrl: "",
  });

  // Same rules as the Excel export (summarizeSales), so the screen and the spreadsheet can't
  // drift apart. "Recebido" is cash that came in during the period: sales paid on the spot plus
  // the fiado_payment entries, never a fiado sale's cumulative amountPaid.
  const {
    totalSold: periodTotalSold,
    fiadoOutstanding: periodFiadoOutstanding,
    totalReceived: periodReceived,
  } = summarizeSales(orders);

  const canEditSales = userData?.role === "ADMIN";
  // Anyone at the counter may start a cancellation; an administrator's login approves it.
  const canCancelSales = userData?.role === "ADMIN" || userData?.role === "CASHIER";
  // A cashier sees the day's sales only (the server answers them with today alone anyway).
  const seesHistory = seesSalesHistory(userData?.role);
  const role = userData?.role;

  useEffect(() => {
    if (!selectedOrder) {
      setIsEditingSale(false);
      return;
    }

    const subtotalFromItems = selectedOrder.items.reduce((sum, item) => sum + Number(item.totalRevenue || 0), 0);
    const initialDiscount =
      typeof selectedOrder.discount === "number"
        ? selectedOrder.discount
        : Math.max(0, subtotalFromItems - Number(selectedOrder.totalAmount || 0));

    const paymentMap: Record<PaymentMethod["method"], string> = {
      DINHEIRO: "0",
      DEBITO: "0",
      CREDITO: "0",
      PIX: "0",
    };

    (selectedOrder.payments || []).forEach((payment) => {
      paymentMap[payment.method] = String(Number(payment.amount || 0));
    });

    setEditDiscount(String(initialDiscount));
    setEditPayments(paymentMap);
    setEditCustomerPhone(selectedOrder.customerPhone || "");
    setIsEditingSale(false);
    setCancellingSale(false);
    setCancelReason("");
    setCancelAdminEmail("");
    setCancelAdminPassword("");
  }, [selectedOrder]);

  const fetchOrders = async (override?: { startDate?: string; endDate?: string }) => {
    setLoading(true);
    try {
      const effectiveStartDate = override?.startDate ?? startDate;
      const effectiveEndDate = override?.endDate ?? endDate;

      let url = "/api/orders";
      const params = new URLSearchParams();
      if (effectiveStartDate) params.append("startDate", effectiveStartDate);
      if (effectiveEndDate) params.append("endDate", effectiveEndDate);
      if (params.toString()) url += `?${params.toString()}`;

      const data = await apiGet(url);
      const normalizedOrders: Order[] = Array.isArray(data) ? data : [];
      normalizedOrders.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      setOrders(normalizedOrders);
      setAppliedRange({ startDate: effectiveStartDate, endDate: effectiveEndDate });
    } catch {
      toast({ title: "Erro ao carregar vendas", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Waits for the role: a cashier asks for today alone, everyone else for the default range.
    if (!role) return;
    if (seesSalesHistory(role)) {
      fetchOrders();
    } else {
      const today = todayISO();
      fetchOrders({ startDate: today, endDate: today });
    }
    fetchStoreSettings();
    // Intentionally run once the role is known, with the default date range — changing the
    // date fields is applied explicitly via the "Filtrar" button (handleFilter), which reads
    // the current startDate/endDate itself. Including fetchOrders here would make every
    // keystroke in the date fields trigger a refetch instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [role]);

  const fetchStoreSettings = async () => {
    try {
      const data = await apiGet("/api/settings");
      setStoreSettings({
        storeName: data.storeName || "Gestão Loja",
        address: data.address || "",
        phone: data.phone || "",
        cnpj: data.cnpj || "",
        footerMessage: data.footerMessage || "Obrigado pela preferência!\nVolte sempre!",
        exchangeDays: Number.isFinite(data.exchangeDays) ? data.exchangeDays : 10,
        logoDataUrl: typeof data.logoDataUrl === "string" ? data.logoDataUrl : "",
      });
    } catch {
      // keep default settings
    }
  };

  const printReceipt = (order: Order) => {
    if (!order) return;

    const receiptWindow = window.open("", "_blank", "width=420,height=700");
    if (!receiptWindow) {
      toast({ title: "Erro ao abrir janela de impressão", variant: "destructive" });
      return;
    }

    const createdAtDate = new Date(order.createdAt);
    const dateStr = createdAtDate.toLocaleDateString("pt-BR");
    const timeStr = createdAtDate.toLocaleTimeString("pt-BR");
    const exchangeDays = Number.isFinite(storeSettings.exchangeDays) ? Math.max(0, Math.floor(storeSettings.exchangeDays)) : 10;
    const exchangeDeadline = new Date(createdAtDate);
    exchangeDeadline.setDate(exchangeDeadline.getDate() + exchangeDays);
    const exchangeDeadlineStr = exchangeDeadline.toLocaleDateString("pt-BR");

    const subtotal = order.items.reduce((sum, item) => sum + Number(item.totalRevenue || 0), 0);
    const discount = Math.max(0, subtotal - Number(order.totalAmount || 0));

    const paymentLabel: Record<PaymentMethod["method"], string> = {
      DINHEIRO: "Dinheiro",
      DEBITO: "Debito",
      CREDITO: "Credito",
      PIX: "PIX",
    };

    const itemsRows = order.items
      .map((item) => {
        const productName = item.product?.name || "Produto removido";
        const itemName = `${productName}${item.size ? ` (${item.size})` : ""}`;
        const itemTotal = Number(item.totalRevenue || 0);
        return `<tr><td>${item.quantity}x ${itemName}</td><td class="right">${formatCurrency(itemTotal)}</td></tr>`;
      })
      .join("");

    const paymentsRows = (order.payments || [])
      .map((payment) => `<tr><td>${paymentLabel[payment.method] || payment.method}</td><td class="right">${formatCurrency(payment.amount)}</td></tr>`)
      .join("");

    const downPaymentRows = (order.downPayments || [])
      .map((payment) => `<tr><td>${paymentLabel[payment.method] || payment.method}</td><td class="right">${formatCurrency(payment.amount)}</td></tr>`)
      .join("");

    const paymentSection = order.isPaidLater
      ? downPaymentRows
        ? `<div class="divider"></div><table><tbody>${downPaymentRows}<tr><td>Fiado</td><td class="right">${formatCurrency(fiadoPortion(order))}</td></tr></tbody></table>`
        : `<div class="divider"></div><div class="section muted"><div class="meta"><strong>Pagamento:</strong> Fiado</div></div>`
      : (order.payments && order.payments.length > 0
        ? `<div class="divider"></div><table><tbody>${paymentsRows}</tbody></table>`
        : "");

    receiptWindow.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Reimpressao de Cupom</title>
        <style>
          * { margin: 0; padding: 0; box-sizing: border-box; }
          html, body { width: 80mm; max-width: 80mm; }
          body {
            font-family: 'Courier New', Courier, monospace;
            font-size: 11px;
            line-height: 1.3;
            font-weight: 600;
            color: #000;
            padding: 0;
            overflow-wrap: anywhere;
            word-break: break-word;
          }
          .receipt { width: 80mm; max-width: 80mm; padding: 2.5mm 2.5mm 3mm; break-after: page; page-break-after: always; }
          .receipt:last-child { break-after: auto; page-break-after: auto; }
          .center { text-align: center; overflow-wrap: anywhere; word-break: break-word; }
          .bold { font-weight: bold; }
          .divider { margin: 8px 0; border-top: 1px dashed #000; }
          .section { margin: 6px 0; }
          .muted { font-size: 11px; }
          .store-name { font-size: 15px; line-height: 1.2; letter-spacing: 0.3px; }
          .line { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
          .meta { margin: 2px 0; }
          .meta strong { display: inline-block; min-width: 78px; }
          .policy { margin: 6px 0; text-align: left; }
          .policy-line { display: block; line-height: 1.3; }
          .validity { text-align: center; margin-top: 6px; }
          .footer-note { text-align: center; }
          .title { font-size: 14px; margin-bottom: 4px; }
          table { width: 100%; border-collapse: collapse; }
          td { vertical-align: top; padding: 1px 0; }
          td.right { text-align: right; white-space: nowrap; padding-left: 8px; }
          .totals td { padding-top: 2px; }
          @media print {
            html, body { width: 80mm !important; max-width: 80mm !important; }
            @page { margin: 0; size: 80mm auto; }
            .receipt { break-after: page; page-break-after: always; }
            .receipt:last-child { break-after: auto; page-break-after: auto; }
          }
        </style>
      </head>
      <body>
        <div class="receipt">
          <div class="center">
            <div class="bold store-name line">${storeSettings.storeName.toUpperCase()}</div>
            ${storeSettings.address ? `<div class="line">${storeSettings.address}</div>` : ""}
            ${storeSettings.phone ? `<div class="line">Tel: ${storeSettings.phone}</div>` : ""}
            ${storeSettings.cnpj ? `<div class="line">CNPJ: ${storeSettings.cnpj}</div>` : ""}
          </div>

          <div class="divider"></div>

          <div class="center title bold">CUPOM NAO FISCAL</div>

          <div class="section muted">
            <div class="meta"><strong>Data:</strong> ${dateStr}</div>
            <div class="meta"><strong>Hora:</strong> ${timeStr}</div>
            <div class="meta"><strong>Documento:</strong> #${order.id.slice(-6).toUpperCase()}</div>
            <div class="meta"><strong>Tipo:</strong> Reimpressao</div>
          </div>

          <div class="divider"></div>

          <table>
            <tbody>${itemsRows}</tbody>
          </table>

          <div class="divider"></div>

          <table class="totals">
            <tbody>
              <tr><td>Subtotal</td><td class="right">${formatCurrency(subtotal)}</td></tr>
              ${discount > 0 ? `<tr><td>Desconto</td><td class="right">-${formatCurrency(discount)}</td></tr>` : ""}
              <tr><td><strong>Total</strong></td><td class="right"><strong>${formatCurrency(order.totalAmount)}</strong></td></tr>
            </tbody>
          </table>

          ${paymentSection}

          <div class="divider"></div>
          <div class="center muted">Documento sem valor fiscal</div>
        </div>

        <div class="receipt">
          <div class="center">
            <div class="bold store-name line">${storeSettings.storeName.toUpperCase()}</div>
            ${storeSettings.address ? `<div class="line">${storeSettings.address}</div>` : ""}
            ${storeSettings.phone ? `<div class="line">Tel: ${storeSettings.phone}</div>` : ""}
          </div>

          <div class="divider"></div>

          <div class="section muted">
            <div class="meta"><strong>Data:</strong> ${dateStr}</div>
            <div class="meta"><strong>Hora:</strong> ${timeStr}</div>
            <div class="meta"><strong>Documento:</strong> #${order.id.slice(-6).toUpperCase()}</div>
            <div class="meta"><strong>Tipo:</strong> Reimpressao</div>
          </div>

          <div class="divider"></div>

          <div class="center section">
            <div class="bold title">COMPROVANTE PARA TROCA</div>
            <div class="section policy">
              <span class="policy-line">Trocas em ate ${exchangeDays} dias</span>
              <span class="policy-line">corridos, mediante apresentacao</span>
              <span class="policy-line">deste comprovante.</span>
            </div>
            <div class="validity"><strong>Valido ate:</strong> ${exchangeDeadlineStr}</div>
            <div class="muted footer-note">Produto deve estar sem uso e com etiqueta.</div>
          </div>

          ${storeSettings.footerMessage
            ? `<div class="divider"></div><div class="center section muted">${storeSettings.footerMessage.split("\n").map((line) => `<div class="line">${line}</div>`).join("")}</div>`
            : ""}

          <div class="divider"></div>
          <div class="center muted"><strong>REIMPRESSAO DE CUPOM</strong></div>
        </div>

        <script>
          window.onload = function() {
            window.print();
            window.onafterprint = function() { window.close(); };
          };
        </script>
      </body>
      </html>
    `);

    receiptWindow.document.close();
  };

  const handleFilter = () => {
    fetchOrders();
  };

  const handleClearFilter = () => {
    setStartDate("");
    setEndDate("");
    fetchOrders({ startDate: "", endDate: "" });
  };

  const applyPreset = (preset: "today" | "yesterday" | "this_week" | "this_month" | "last_30" | "last_90" | "all") => {
    const today = new Date();
    const toISO = toStoreISODate;

    if (preset === "all") {
      setStartDate("");
      setEndDate("");
      fetchOrders({ startDate: "", endDate: "" });
      return;
    }

    if (preset === "today") {
      const t = toISO(today);
      setStartDate(t);
      setEndDate(t);
      fetchOrders({ startDate: t, endDate: t });
      return;
    }

    if (preset === "yesterday") {
      const y = new Date(today);
      y.setDate(today.getDate() - 1);
      const d = toISO(y);
      setStartDate(d);
      setEndDate(d);
      fetchOrders({ startDate: d, endDate: d });
      return;
    }

    if (preset === "this_week") {
      const dayOfWeek = today.getDay();
      const monday = new Date(today);
      monday.setDate(today.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
      const start = toISO(monday);
      const end = toISO(today);
      setStartDate(start);
      setEndDate(end);
      fetchOrders({ startDate: start, endDate: end });
      return;
    }

    if (preset === "this_month") {
      const firstDay = new Date(today.getFullYear(), today.getMonth(), 1);
      const start = toISO(firstDay);
      const end = toISO(today);
      setStartDate(start);
      setEndDate(end);
      fetchOrders({ startDate: start, endDate: end });
      return;
    }

    if (preset === "last_30" || preset === "last_90") {
      const days = preset === "last_30" ? 30 : 90;
      const start = new Date(today);
      start.setDate(today.getDate() - (days - 1));
      const startIso = toISO(start);
      const endIso = toISO(today);
      setStartDate(startIso);
      setEndDate(endIso);
      fetchOrders({ startDate: startIso, endDate: endIso });
    }
  };

  const exportExcel = async () => {
    if (orders.length === 0) return;
    setExporting(true);
    try {
      // Carregado só no clique: o gerador de planilha pesa ~1 MB.
      const { downloadSalesReportXlsx } = await import("@/lib/export/sales-report-xlsx");
      await downloadSalesReportXlsx({
        sales: orders,
        store: storeSettings,
        period: appliedRange,
      });
    } catch (error) {
      toast({
        title: "Erro ao gerar planilha",
        description: error instanceof Error ? error.message : "Erro desconhecido",
        variant: "destructive",
      });
    } finally {
      setExporting(false);
    }
  };

  const handleSaveSaleEdit = async () => {
    if (!selectedOrder) return;
    if (selectedOrder.isCancelled) {
      toast({ title: "Venda cancelada não pode ser editada", variant: "destructive" });
      return;
    }

    const safeDiscount = Number(editDiscount || 0);
    if (!Number.isFinite(safeDiscount) || safeDiscount < 0) {
      toast({ title: "Desconto inválido", variant: "destructive" });
      return;
    }

    const payments: PaymentMethod[] = (Object.keys(editPayments) as PaymentMethod["method"][])
      .map((method) => ({
        method,
        amount: Number(editPayments[method] || 0),
      }))
      .filter((payment) => Number.isFinite(payment.amount) && payment.amount > 0);

    const trimmedPhone = editCustomerPhone.trim();
    if (trimmedPhone && !isValidPhone(trimmedPhone)) {
      toast({ title: "Celular do cliente incompleto", description: "Confira o DDD ou deixe o campo em branco.", variant: "destructive" });
      return;
    }

    setSavingSaleEdit(true);
    try {
      const updatedOrder = (await apiPatch("/api/orders", {
        orderId: selectedOrder.id,
        discount: safeDiscount,
        payments,
        customerPhone: trimmedPhone ? formatPhone(trimmedPhone) : undefined,
      })) as Order;

      setSelectedOrder(updatedOrder);
      await fetchOrders();
      setIsEditingSale(false);
      toast({ title: "Venda atualizada com sucesso" });
    } catch (error) {
      toast({
        title: "Erro ao atualizar venda",
        description: error instanceof Error ? error.message : "Erro desconhecido",
        variant: "destructive",
      });
    } finally {
      setSavingSaleEdit(false);
    }
  };

  const handleCancelSale = async () => {
    if (!selectedOrder) return;
    if (selectedOrder.isCancelled) {
      toast({ title: "Venda já cancelada", variant: "destructive" });
      return;
    }

    const adminEmail = cancelAdminEmail.trim();
    if (!adminEmail || !cancelAdminPassword) {
      toast({ title: "Informe o e-mail e a senha de um administrador", variant: "destructive" });
      return;
    }

    setCancellingSale(true);
    try {
      // The administrator signs in on the side: whoever is at the counter stays signed in.
      let authorizerToken: string;
      try {
        authorizerToken = await getAdminAuthorizationToken(adminEmail, cancelAdminPassword);
      } catch (error) {
        toast({
          title: "Administrador não confirmado",
          description: adminAuthorizationErrorMessage(error),
          variant: "destructive",
        });
        return;
      }

      const updated = (await apiPost("/api/orders", {
        orderId: selectedOrder.id,
        reason: cancelReason.trim(),
        authorizerToken,
      })) as Order;

      setSelectedOrder(updated);
      await fetchOrders();
      setIsEditingSale(false);
      setCancelAdminEmail("");
      setCancelAdminPassword("");

      toast({
        title: "Venda cancelada com sucesso",
        description: updated.cancellationAuthorizedByName
          ? `Autorizada por ${updated.cancellationAuthorizedByName}.`
          : undefined,
      });
    } catch (error) {
      toast({
        title: "Erro ao cancelar venda",
        description: error instanceof Error ? error.message : "Erro desconhecido",
        variant: "destructive",
      });
    } finally {
      setCancellingSale(false);
    }
  };

  const paymentLabel = (method: string) =>
    method === "DINHEIRO" ? "Dinheiro" : method === "DEBITO" ? "Débito" : method === "CREDITO" ? "Crédito" : method === "PIX" ? "PIX" : method;

  const renderPayment = (order: (typeof orders)[number]) =>
    order.entryType === "fiado_payment" ? (
      <Badge variant="positive">Recebimento fiado · {paymentLabel(order.payments?.[0]?.method || "")}</Badge>
    ) : order.isPaidLater ? (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {/* What was paid at the counter with the sale, then what went on the account. */}
        {order.downPayments && order.downPayments.length > 0 && (
          <span className="text-sm text-ink-2">{order.downPayments.map((p) => paymentLabel(p.method)).join(" + ")} +</span>
        )}
        <Badge variant={order.paidAt ? "positive" : "destructive"}>
          {order.paidAt ? "Fiado pago" : `Fiado · ${formatCurrency(order.remainingAmount ?? order.totalAmount)}`}
        </Badge>
      </span>
    ) : order.payments && order.payments.length > 0 ? (
      <span className="text-sm text-ink-2">{order.payments.map((p) => paymentLabel(p.method)).join(" + ")}</span>
    ) : (
      <span className="text-ink-3">—</span>
    );

  return (
    <div className="space-y-4 md:space-y-6">
      <PageHeader
        title="Vendas"
        meta={
          !loading ? (
            <span>
              <b className="font-semibold text-ink">
                {orders.filter((o) => o.entryType !== "fiado_payment").length}
              </b>{" "}
              {seesHistory ? "vendas no período" : "vendas hoje"}
            </span>
          ) : null
        }
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={exportExcel}
            disabled={loading || exporting || orders.length === 0}
          >
            <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
            {exporting ? "Gerando…" : "Exportar Excel"}
          </Button>
        }
        className="mb-0 md:mb-0"
      />

      {seesHistory ? (
        <div className="space-y-3">
          <div className="-mx-3 flex gap-1.5 scroll-row overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:px-0" role="group" aria-label="Períodos rápidos">
            {([
              ["today", "Hoje"],
              ["yesterday", "Ontem"],
              ["this_week", "Esta semana"],
              ["this_month", "Este mês"],
              ["last_30", "Últimos 30 dias"],
              ["last_90", "Últimos 90 dias"],
              ["all", "Todo o período"],
            ] as const).map(([preset, label]) => (
              <button
                key={preset}
                type="button"
                onClick={() => applyPreset(preset)}
                className="inline-flex h-9 flex-shrink-0 items-center border border-rule-strong bg-paper px-3 text-sm font-semibold text-ink transition-colors hover:border-ink"
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="sales-start" className="text-xs">De</Label>
              <Input
                id="sales-start"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="h-9 w-[160px]"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sales-end" className="text-xs">Até</Label>
              <Input
                id="sales-end"
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="h-9 w-[160px]"
              />
            </div>
            <Button size="sm" onClick={handleFilter}>Filtrar</Button>
            <Button variant="ghost" size="sm" onClick={handleClearFilter}>
              Limpar
            </Button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-ink-3">Vendas de hoje. As vendas de outros dias ficam com o administrador.</p>
      )}

      <TotalsStrip
        items={[
          { label: "Total vendido", value: loading ? "…" : formatCurrency(periodTotalSold) },
          { label: "Fiado a receber", value: loading ? "…" : formatCurrency(periodFiadoOutstanding), tone: !loading && periodFiadoOutstanding > 0 ? "debt" : "neutral" },
          { label: "Recebido", value: loading ? "…" : formatCurrency(periodReceived), tone: "positive" },
        ]}
      />

      {loading ? (
        <div className="space-y-2" aria-hidden="true">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-12 animate-pulse border border-rule bg-paper" />
          ))}
        </div>
      ) : orders.length === 0 ? (
        <p className="border border-rule bg-paper px-5 py-12 text-center text-sm text-ink-3">
          {seesHistory ? "Nenhuma venda no período. Escolha outro período acima." : "Nenhuma venda hoje ainda."}
        </p>
      ) : (
        <>
          <div className="hidden border border-rule bg-paper md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Pedido</TableHead>
                  <TableHead>Data</TableHead>
                  <TableHead className="text-right">Itens</TableHead>
                  <TableHead>Pagamento</TableHead>
                  <TableHead>Cliente</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead className="pr-4 text-right"><span className="sr-only">Ações</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {orders?.map((order) => (
                  <TableRow
                    key={order.id}
                    className={order.isCancelled ? "text-ink-3" : order.entryType === "fiado_payment" ? "bg-verde-tint/30" : undefined}
                  >
                    <TableCell className="pl-4 font-semibold">
                      {order.entryType === "fiado_payment" ? (
                        <div className="flex items-center gap-2 text-ink-2">
                          <Banknote className="h-4 w-4" aria-hidden="true" />
                          <span>Pagamento de fiado</span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span>#{order.id.slice(-6).toUpperCase()}</span>
                          {order.isCancelled && <Badge variant="destructive">Cancelada</Badge>}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap tabular-nums text-ink-2">{formatDate(new Date(order.createdAt))}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {order.entryType === "fiado_payment" ? <span className="text-ink-3">—</span> : order.items.length}
                    </TableCell>
                    <TableCell>{renderPayment(order)}</TableCell>
                    <TableCell>
                      {order.clientName || order.customerPhone ? (
                        <span className="text-sm">{order.clientName || order.customerPhone}</span>
                      ) : (
                        <span className="text-ink-3">—</span>
                      )}
                    </TableCell>
                    <TableCell className={cn("text-right font-semibold tabular-nums", order.isCancelled && "line-through")}>
                      {order.isCancelled ? "R$ 0,00" : formatCurrency(order.totalAmount)}
                    </TableCell>
                    <TableCell className="pr-4 text-right">
                      {order.entryType === "fiado_payment" ? (
                        <span className="text-ink-3">—</span>
                      ) : (
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => printReceipt(order)}
                            title="Reimprimir cupom"
                            aria-label={`Reimprimir cupom do pedido ${order.id.slice(-6).toUpperCase()}`}
                          >
                            <Printer className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => setSelectedOrder(order)}
                            title="Ver detalhes"
                            aria-label={`Ver pedido ${order.id.slice(-6).toUpperCase()}`}
                          >
                            <Eye className="h-4 w-4" />
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <ul className="divide-y divide-rule border border-rule bg-paper md:hidden">
            {orders?.map((order) => (
              <li key={order.id} className={order.entryType === "fiado_payment" ? "bg-verde-tint/30" : undefined}>
                {order.entryType === "fiado_payment" ? (
                  <div className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-3 py-3 text-left">
                    <span className="flex items-center gap-2 font-semibold text-ink-2">
                      <Banknote className="h-4 w-4" aria-hidden="true" />
                      Pagamento de fiado
                    </span>
                    <span className="text-right font-tag text-xl font-extrabold tabular-nums">
                      {formatCurrency(order.totalAmount)}
                    </span>
                    <span className="text-sm text-ink-3">
                      {formatDate(new Date(order.createdAt))}
                      {order.clientName ? ` · ${order.clientName}` : ""}
                    </span>
                    <span className="text-right">{renderPayment(order)}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setSelectedOrder(order)}
                    className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-3 py-3 text-left"
                  >
                    <span className="font-semibold">
                      #{order.id.slice(-6).toUpperCase()}
                      {order.isCancelled ? <Badge variant="destructive" className="ml-2 align-[1px]">Cancelada</Badge> : null}
                    </span>
                    <span className={cn("text-right font-tag text-xl font-extrabold tabular-nums", order.isCancelled && "text-ink-3 line-through")}>
                      {order.isCancelled ? "R$ 0,00" : formatCurrency(order.totalAmount)}
                    </span>
                    <span className="text-sm text-ink-3">
                      {formatDate(new Date(order.createdAt))} · {order.items.length} {order.items.length === 1 ? "item" : "itens"}
                      {order.clientName || order.customerPhone ? ` · ${order.clientName || order.customerPhone}` : ""}
                    </span>
                    <span className="text-right">{renderPayment(order)}</span>
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      <Dialog open={!!selectedOrder} onOpenChange={() => setSelectedOrder(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              Pedido #{selectedOrder?.id.slice(-6).toUpperCase()}
            </DialogTitle>
          </DialogHeader>
          {selectedOrder && (
            <div className="space-y-4">
              <div className="flex items-end justify-between gap-3 border-b-[1.5px] border-dashed border-rule-strong pb-3">
                <span className="text-sm text-ink-2">
                  {formatDate(new Date(selectedOrder.createdAt))}
                  {selectedOrder.customerPhone ? <span className="block">Cliente: {selectedOrder.customerPhone}</span> : null}
                </span>
                <span className={selectedOrder.isCancelled ? "text-ink-3 line-through" : undefined}>
                  <PriceTag value={selectedOrder.isCancelled ? 0 : selectedOrder.totalAmount} className="text-[32px]" />
                </span>
              </div>

              {selectedOrder.isCancelled && (
                <div className="space-y-1 border border-vermelho/30 bg-vermelho-tint p-3 text-sm text-vermelho">
                  <p className="font-medium">Venda cancelada</p>
                  <p>
                    Motivo: {selectedOrder.cancellationReason || "Sem motivo informado"}
                  </p>
                  {selectedOrder.cancelledAt && (
                    <p>Cancelada em: {formatDate(new Date(selectedOrder.cancelledAt))}</p>
                  )}
                  {selectedOrder.cancellationAuthorizedByName && (
                    <p>Autorizada por: {selectedOrder.cancellationAuthorizedByName}</p>
                  )}
                </div>
              )}

              {canEditSales && !selectedOrder.isPaidLater && !selectedOrder.isCancelled && (
                <div className="space-y-3 border border-rule p-3">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-semibold">Corrigir venda <span className="font-normal text-ink-3">· administrador</span></p>
                    {!isEditingSale ? (
                      <Button variant="outline" size="sm" onClick={() => setIsEditingSale(true)}>
                        Editar venda
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setIsEditingSale(false)}
                        disabled={savingSaleEdit}
                      >
                        Cancelar
                      </Button>
                    )}
                  </div>

                  {isEditingSale && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <Label>Desconto</Label>
                        <Input
                          type="number"
                          min="0"
                          step="0.01"
                          value={editDiscount}
                          onChange={(e) => setEditDiscount(e.target.value)}
                        />
                      </div>

                      <div className="space-y-1">
                        <Label>Celular do cliente</Label>
                        <Input
                          type="tel"
                          inputMode="tel"
                          placeholder="(11) 98765-4321"
                          value={editCustomerPhone}
                          onChange={(e) => setEditCustomerPhone(e.target.value)}
                          onBlur={() => setEditCustomerPhone((current) => (current.trim() ? formatPhone(current) : current))}
                        />
                      </div>

                      {(Object.keys(editPayments) as PaymentMethod["method"][]).map((method) => (
                        <div key={method} className="space-y-1">
                          <Label>
                            {method === "DINHEIRO" && "Dinheiro"}
                            {method === "DEBITO" && "Débito"}
                            {method === "CREDITO" && "Crédito"}
                            {method === "PIX" && "PIX"}
                          </Label>
                          <Input
                            type="number"
                            min="0"
                            step="0.01"
                            value={editPayments[method]}
                            onChange={(e) =>
                              setEditPayments((current) => ({
                                ...current,
                                [method]: e.target.value,
                              }))
                            }
                          />
                        </div>
                      ))}

                      <div className="sm:col-span-2 flex justify-end">
                        <Button onClick={handleSaveSaleEdit} disabled={savingSaleEdit}>
                          {savingSaleEdit ? "Salvando…" : "Salvar correções"}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {canCancelSales &&
                !selectedOrder.isCancelled &&
                // A fiado sale can be cancelled until the client pays something after the sale;
                // a down payment made with it is undone with it.
                (!selectedOrder.isPaidLater ||
                  !(Number(selectedOrder.amountPaid || 0) - downPaymentTotal(selectedOrder) > 0.009)) && (
                <div className="space-y-3 border border-vermelho/30 bg-vermelho-tint p-3">
                  <p className="text-sm font-semibold text-vermelho">Cancelar venda <span className="font-normal">· autorização de administrador</span></p>
                  <p className="text-xs text-vermelho">
                    {selectedOrder.isPaidLater
                      ? downPaymentTotal(selectedOrder) > 0
                        ? `O cancelamento mantém o histórico da venda, devolve as peças ao estoque, tira ${formatCurrency(fiadoPortion(selectedOrder))} do saldo do cliente e os ${formatCurrency(downPaymentTotal(selectedOrder))} pagos na hora do caixa e dos relatórios.`
                        : "O cancelamento mantém o histórico da venda, devolve as peças ao estoque e tira o valor do saldo do cliente e dos relatórios."
                      : "O cancelamento mantém o histórico da venda, mas remove o impacto dela dos números de caixa e relatórios."}
                  </p>
                  <p className="text-xs text-vermelho">
                    Um administrador digita o próprio e-mail e senha para autorizar. Quem está no caixa continua conectado.
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1 sm:col-span-2">
                      <Label>Motivo do cancelamento</Label>
                      <Input
                        placeholder="Ex.: venda lançada em duplicidade"
                        value={cancelReason}
                        onChange={(e) => setCancelReason(e.target.value)}
                      />
                    </div>
                    {/* The administrator's own login (checked by Firebase, on the side), not the store's
                        shared "senha do administrador" that PDV and Trocas ask for. Autofill is off so
                        the browser neither offers the cashier's saved login nor keeps the admin's. */}
                    <div className="space-y-1">
                      <Label htmlFor="cancel-admin-email">E-mail do administrador</Label>
                      <Input
                        id="cancel-admin-email"
                        type="email"
                        autoComplete="off"
                        placeholder="admin@email.com"
                        value={cancelAdminEmail}
                        onChange={(e) => setCancelAdminEmail(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="cancel-admin-password">Senha do administrador</Label>
                      <Input
                        id="cancel-admin-password"
                        type="password"
                        autoComplete="off"
                        placeholder="A senha que usa para entrar"
                        value={cancelAdminPassword}
                        onChange={(e) => setCancelAdminPassword(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !cancellingSale) void handleCancelSale();
                        }}
                      />
                    </div>
                    <div className="sm:col-span-2 flex justify-end">
                      <Button variant="destructive" onClick={handleCancelSale} disabled={cancellingSale}>
                        {cancellingSale ? "Cancelando…" : "Cancelar venda"}
                      </Button>
                    </div>
                  </div>
                </div>
              )}

              {selectedOrder.isPaidLater && (
                <div className={`border p-3 ${selectedOrder.paidAt ? 'border-verde/30 bg-verde-tint' : 'border-vermelho/30 bg-vermelho-tint'}`}>
                  <div className="flex justify-between items-center">
                    <div>
                      <p className={`font-semibold ${selectedOrder.paidAt ? 'text-verde' : 'text-vermelho'}`}>
                        {selectedOrder.paidAt ? 'Venda no fiado · paga' : 'Venda no fiado · em aberto'}
                      </p>
                      <p className="text-sm text-ink-2">Cliente: {selectedOrder.clientName}</p>
                      {downPaymentTotal(selectedOrder) > 0 && (
                        <p className="text-xs text-ink-2">
                          Na compra: {formatCurrency(downPaymentTotal(selectedOrder))} pago na hora · {formatCurrency(fiadoPortion(selectedOrder))} no fiado
                        </p>
                      )}
                      <p className="text-xs text-ink-2">
                        Pago {formatCurrency(selectedOrder.amountPaid || 0)} · falta {formatCurrency(selectedOrder.remainingAmount ?? selectedOrder.totalAmount)}
                      </p>
                    </div>
                    {selectedOrder.paidAt && (
                      <p className="text-xs text-verde">
                        Quitado em {formatDate(new Date(selectedOrder.paidAt))}
                      </p>
                    )}
                  </div>
                </div>
              )}

              {selectedOrder.isPaidLater && selectedOrder.paymentHistory && selectedOrder.paymentHistory.length > 0 && (
                <div>
                  <h4 className="mb-2 font-tag text-base font-bold uppercase tracking-[0.06em] text-ink-2">Pagamentos recebidos</h4>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Data</TableHead>
                        <TableHead>Forma</TableHead>
                        <TableHead className="text-right">Valor</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {selectedOrder.paymentHistory.map((p) => (
                        <TableRow key={p.id}>
                          <TableCell>{formatDate(new Date(p.createdAt))}</TableCell>
                          <TableCell>
                            {p.method === "DINHEIRO" && "Dinheiro"}
                            {p.method === "DEBITO" && "Débito"}
                            {p.method === "CREDITO" && "Crédito"}
                            {p.method === "PIX" && "PIX"}
                            {p.atSale && <span className="text-ink-3"> · na compra</span>}
                          </TableCell>
                          <TableCell className="text-right">{formatCurrency(p.amount)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}

              {selectedOrder.payments && selectedOrder.payments.length > 0 && (
                <div>
                  <h4 className="mb-2 font-tag text-base font-bold uppercase tracking-[0.06em] text-ink-2">Formas de pagamento</h4>
                  <div className="grid grid-cols-2 gap-2">
                    {selectedOrder.payments.map((payment, index) => (
                      <div key={index} className="flex items-center gap-2 border border-rule bg-sub p-2">
                        {payment.method === "DINHEIRO" && <Banknote className="h-4 w-4 text-ink-2" />}
                        {payment.method === "DEBITO" && <CreditCard className="h-4 w-4 text-ink-2" />}
                        {payment.method === "CREDITO" && <CreditCard className="h-4 w-4 text-ink-2" />}
                        {payment.method === "PIX" && <Smartphone className="h-4 w-4 text-ink-2" />}
                        <span className="text-sm">
                          {payment.method === "DINHEIRO" && "Dinheiro"}
                          {payment.method === "DEBITO" && "Débito"}
                          {payment.method === "CREDITO" && "Crédito"}
                          {payment.method === "PIX" && "PIX"}
                        </span>
                        <span className="ml-auto font-semibold tabular-nums">{formatCurrency(payment.amount)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <h4 className="mb-2 font-tag text-base font-bold uppercase tracking-[0.06em] text-ink-2">Itens</h4>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Produto</TableHead>
                      <TableHead className="text-right">Qtd</TableHead>
                      <TableHead className="text-right">Preço</TableHead>
                      <TableHead className="text-right">Total</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {selectedOrder.items?.map((item) => (
                      <TableRow key={item.id}>
                        <TableCell>{item.product?.name || "Produto removido"}</TableCell>
                        <TableCell className="text-right">
                          {item.quantity}
                        </TableCell>
                        <TableCell className="text-right">
                          {formatCurrency(item.unitPrice)}
                        </TableCell>
                        <TableCell className="text-right">
                          {formatCurrency(item.totalRevenue)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="flex justify-end">
                <Button variant="outline" onClick={() => printReceipt(selectedOrder)}>
                  <Printer className="h-4 w-4" aria-hidden="true" />
                  Reimprimir cupom
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
