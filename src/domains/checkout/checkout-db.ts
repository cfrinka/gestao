import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import type { FinancialMovementPaymentMethod, OrderItem, PaymentMethod, Product } from "@/lib/db-types";
import { HttpError, IDEMPOTENCY_CONFLICT_MESSAGE, closedMonthError } from "@/lib/api/http-errors";
import { roundMoney } from "@/lib/money";
import type {
  CheckoutIdempotency,
  CheckoutOrder,
  CheckoutResult,
  FiadoStanding,
  ProcessCheckoutInput,
} from "@/domains/checkout/repository";
import { toCompetencyMonth } from "@/lib/dates";
import { convertTimestamp } from "@/domains/shared/firestore-serializers";
import { oldestOpenFiadoAt, type FiadoOrderLike } from "@/domains/clients/fiado-credit";
import { isValidPhone } from "@/lib/phone";

function idempotencyRef(idempotency: CheckoutIdempotency) {
  // Same document layout as domains/shared/idempotency.ts uses for the other flows.
  return adminDb.collection("idempotencyKeys").doc(`checkout:${idempotency.ownerId}:${idempotency.key}`);
}

export async function findCompletedCheckout(idempotency: CheckoutIdempotency): Promise<CheckoutOrder | null> {
  const snap = await idempotencyRef(idempotency).get();
  const data = snap.data() as { requestHash?: string; status?: string; response?: CheckoutOrder } | undefined;
  if (!data || data.status !== "COMPLETED" || data.requestHash !== idempotency.requestHash) return null;
  return data.response ?? null;
}

export async function getFiadoStanding(clientId: string): Promise<FiadoStanding | null> {
  const [clientSnap, ordersSnap] = await Promise.all([
    adminDb.collection("clients").doc(clientId).get(),
    adminDb.collection("orders").where("clientId", "==", clientId).where("isPaidLater", "==", true).get(),
  ]);
  if (!clientSnap.exists) return null;
  const data = clientSnap.data() as { name?: string; balance?: number; phone?: string };
  return {
    name: String(data.name || "").trim() || "Cliente",
    balance: roundMoney(Number(data.balance || 0)),
    phone: String(data.phone || ""),
    oldestOpenAt: oldestOpenFiadoAt(ordersSnap.docs.map((doc) => doc.data() as FiadoOrderLike)),
  };
}

function mapOrderPaymentMethodToFinancial(method: PaymentMethod["method"]): FinancialMovementPaymentMethod {
  if (method === "DINHEIRO") return "cash";
  if (method === "PIX") return "pix";
  if (method === "CREDITO") return "credit";
  return "debit";
}

function paymentAmount(payments: PaymentMethod[], method: PaymentMethod["method"]): number {
  return payments.find((p) => p.method === method)?.amount || 0;
}

export async function processCheckout(input: ProcessCheckoutInput): Promise<CheckoutResult> {
  const { items, payments, change, discount, expectedTotal, clientId, payLater, idempotency } = input;
  // A fiado sale's down payment: paid at the counter now, the rest goes on the client's account.
  const downPayments = payLater ? input.downPayments || [] : [];
  const paidAtSale = roundMoney(downPayments.reduce((sum, payment) => sum + payment.amount, 0));

  if (input.createdByRole !== "ADMIN" && input.createdByRole !== "CASHIER") {
    throw new HttpError(403, "Seu perfil não pode registrar vendas");
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, "Adicione ao menos um produto à venda");
  }

  const now = new Date();
  const nowTs = Timestamp.fromDate(now);
  const competencyMonth = toCompetencyMonth(now);

  const orderRef = adminDb.collection("orders").doc();
  const saleMovementRef = adminDb.collection("financialMovements").doc();
  const cogsMovementRef = adminDb.collection("financialMovements").doc();
  const idemRef = idempotencyRef(idempotency);
  const openRegisterQuery = adminDb
    .collection("cashRegisters")
    .where("userId", "==", input.createdById)
    .where("status", "==", "OPEN")
    .limit(1);
  const clientRef = payLater && clientId ? adminDb.collection("clients").doc(clientId) : null;

  // Stock is validated and decremented inside this transaction (read-then-write, atomically)
  // so concurrent checkouts for the same product/size can't both pass the stock check and
  // both decrement — Firestore retries the transaction on contention instead. The register
  // totals and the fiado balance are written here too, so a sale can never exist without them.
  const productIds = Array.from(new Set(items.map((item) => item.productId)));
  const productRefs = productIds.map((id) => adminDb.collection("products").doc(id));

  const result = await adminDb.runTransaction(async (tx) => {
    // Every read is issued at once: the sale costs one round of reads plus the commit.
    const [idemSnap, closureSnap, registerQuerySnap, clientSnap, productSnaps] = await Promise.all([
      tx.get(idemRef),
      tx.get(adminDb.collection("financialClosures").doc(competencyMonth)),
      tx.get(openRegisterQuery),
      clientRef ? tx.get(clientRef) : Promise.resolve(null),
      Promise.all(productRefs.map((ref) => tx.get(ref))),
    ]);

    const previous = idemSnap.data() as { requestHash?: string; status?: string; response?: CheckoutOrder } | undefined;
    if (previous) {
      if (previous.requestHash !== idempotency.requestHash) {
        throw new HttpError(409, IDEMPOTENCY_CONFLICT_MESSAGE);
      }
      if (previous.status === "COMPLETED" && previous.response) {
        return { replayed: true as const, order: previous.response };
      }
    }

    if (closureSnap.exists) {
      throw closedMonthError(competencyMonth);
    }

    const registerDoc = registerQuerySnap.docs[0];
    if (!registerDoc) {
      throw new HttpError(409, "Abra o caixa para finalizar a venda.");
    }
    const registerRef = registerDoc.ref;
    const cashRegisterId = registerDoc.id;

    if (clientRef && !clientSnap?.exists) {
      throw new HttpError(404, "Cliente não encontrado");
    }
    const clientName = clientSnap?.exists ? String(clientSnap.data()?.name || "").trim() || undefined : undefined;

    const productsById = new Map<string, Product>();
    for (const snap of productSnaps) {
      if (!snap.exists) {
        throw new HttpError(404, "Um dos produtos da venda não existe mais. Atualize a tela.");
      }
      const data = snap.data() as Product;
      productsById.set(snap.id, {
        ...data,
        id: snap.id,
        sizes: Array.isArray(data.sizes) ? data.sizes.map((s) => ({ ...s })) : [],
      });
    }

    let subtotal = 0;
    let cogsTotal = 0;
    const orderItems: Omit<OrderItem, "id">[] = [];

    for (const item of items) {
      const product = productsById.get(item.productId);
      if (!product) {
        throw new HttpError(404, "Um dos produtos da venda não existe mais. Atualize a tela.");
      }
      const quantity = Number(item.quantity);

      // A custom-price product has no stock: the catalogue (read inside this transaction, never
      // the client) is what grants it an unchecked, cashier-typed price in the first place.
      if (product.isCustomPrice) {
        const typedPrice = Number(item.unitPrice || 0);
        if (typedPrice <= 0) {
          throw new HttpError(400, "Informe o valor do produto personalizado");
        }
      } else if (product.sizes.length > 0) {
        const sizeEntry = product.sizes.find((s) => s.size === item.size);
        if (!sizeEntry || sizeEntry.stock < quantity) {
          throw new HttpError(
            409,
            `Estoque insuficiente de ${product.name} no tamanho ${item.size}. Disponível: ${sizeEntry?.stock || 0}`
          );
        }
        sizeEntry.stock -= quantity;
      } else {
        if (product.stock < quantity) {
          throw new HttpError(409, `Estoque insuficiente de ${product.name}. Disponível: ${product.stock}`);
        }
        product.stock -= quantity;
      }

      const unitCost = Number(product.costPrice || 0);
      const unitPrice = product.isCustomPrice ? Number(item.unitPrice || 0) : Number(product.salePrice || 0);
      const totalCost = roundMoney(unitCost * quantity);
      const totalRevenue = roundMoney(unitPrice * quantity);
      const profit = roundMoney(totalRevenue - totalCost);

      subtotal += totalRevenue;
      cogsTotal += totalCost;

      orderItems.push({
        orderId: "",
        productId: product.id,
        productName: product.name,
        ...(product.ownerId ? { ownerId: product.ownerId } : {}),
        size: item.size,
        quantity,
        unitCostAtSale: unitCost,
        unitCost,
        unitPrice,
        totalCost,
        totalRevenue,
        profit,
        ...(product.isCustomPrice ? { isCustomPrice: true } : {}),
      });
    }

    const customProductTotal = roundMoney(
      orderItems.filter((item) => item.isCustomPrice).reduce((sum, item) => sum + item.totalRevenue, 0)
    );

    subtotal = roundMoney(subtotal);
    cogsTotal = roundMoney(cogsTotal);
    const totalAmount = roundMoney(Math.max(0, subtotal - discount));

    // Payments were settled against the total the POS showed. If a price changed in between,
    // the cashier must see the new total before charging it.
    if (Math.abs(totalAmount - expectedTotal) > 0.01) {
      throw new HttpError(409, "O preço de algum produto mudou. Atualize a tela e refaça a venda.");
    }

    const fiadoAmount = roundMoney(totalAmount - paidAtSale);
    if (payLater && fiadoAmount <= 0.01) {
      throw new HttpError(400, "O valor pago agora cobre a venda toda. Tire o fiado e finalize como venda normal.");
    }
    // The down payment is the client's first payment on this fiado sale, made with it: it shows
    // in their payment history and in amountPaid like any later payment, marked as made at sale.
    const downPaymentHistory = downPayments.map((payment) => ({
      id: `pay_${now.getTime()}_${orderRef.id}_${payment.method}`,
      amount: payment.amount,
      method: payment.method,
      receivedByUserId: input.createdById,
      receivedByUserName: input.createdByName,
      createdAt: nowTs,
      atSale: true,
    }));

    tx.set(orderRef, {
      subtotal,
      discount,
      totalAmount,
      cogsTotal,
      payments,
      ...(change > 0 ? { change } : {}),
      ...(input.customerPhone ? { customerPhone: input.customerPhone } : {}),
      ...(input.promoDiscount > 0 ? { promoDiscount: input.promoDiscount } : {}),
      ...(input.manualDiscount > 0 ? { manualDiscount: input.manualDiscount } : {}),
      ...(customProductTotal > 0 ? { customProductTotal } : {}),
      cashRegisterId,
      isCancelled: false,
      createdById: input.createdById,
      createdByName: input.createdByName,
      ...(clientId ? { clientId } : {}),
      ...(clientName ? { clientName } : {}),
      ...(payLater && {
        isPaidLater: true,
        amountPaid: paidAtSale,
        remainingAmount: fiadoAmount,
        paymentHistory: downPaymentHistory,
        ...(paidAtSale > 0 ? { downPayments } : {}),
      }),
      createdAt: nowTs,
    });

    tx.set(saleMovementRef, {
      type: "SALE_REVENUE",
      direction: "IN",
      amount: totalAmount,
      relatedEntity: { kind: "order", id: orderRef.id },
      occurredAt: nowTs,
      competencyMonth,
      createdBy: input.createdById,
      metadata: {
        subtotal,
        discount,
        isPaidLater: payLater,
        payments: payments.map((payment) => ({
          method: mapOrderPaymentMethodToFinancial(payment.method),
          amount: payment.amount,
        })),
        // The part of a fiado sale paid now (its own FIADO_PAYMENT movements below carry the cash).
        ...(paidAtSale > 0 ? { downPayment: paidAtSale } : {}),
      },
    });

    // The down payment is cash like any fiado payment: the cash-flow, payment-mix and aging
    // reports read it from these movements. `atSale` keeps it out of the list of later receipts.
    for (const payment of downPayments) {
      tx.set(adminDb.collection("financialMovements").doc(), {
        type: "FIADO_PAYMENT",
        direction: "IN",
        amount: payment.amount,
        paymentMethod: mapOrderPaymentMethodToFinancial(payment.method),
        relatedEntity: { kind: "order", id: orderRef.id },
        occurredAt: nowTs,
        competencyMonth,
        createdBy: clientId,
        metadata: {
          clientId,
          clientName: clientName || "Cliente",
          description: `Entrada da compra de ${clientName || "cliente"}`,
          orderId: orderRef.id,
          isFullPayment: false,
          remainingBefore: totalAmount,
          remainingAfter: fiadoAmount,
          receivedByUserId: input.createdById,
          receivedByUserName: input.createdByName,
          cashRegisterId,
          atSale: true,
        },
      });
    }

    tx.set(cogsMovementRef, {
      type: "COGS",
      direction: "OUT",
      amount: cogsTotal,
      relatedEntity: { kind: "order", id: orderRef.id },
      occurredAt: nowTs,
      competencyMonth,
      createdBy: input.createdById,
    });

    for (const itemData of orderItems) {
      const itemRef = adminDb.collection("orderItems").doc();
      tx.set(itemRef, { ...itemData, orderId: orderRef.id, createdAt: nowTs });
    }

    for (const [productId, product] of Array.from(productsById.entries())) {
      // A custom-price product never carries stock: there is nothing here to write back.
      if (product.isCustomPrice) continue;
      const productRef = adminDb.collection("products").doc(productId);
      if (product.sizes.length > 0) {
        const newStock = product.sizes.reduce((sum, s) => sum + Number(s.stock || 0), 0);
        tx.update(productRef, {
          stock: newStock,
          sizes: product.sizes,
          updatedAt: nowTs,
        });
      } else {
        tx.update(productRef, {
          stock: product.stock,
          updatedAt: nowTs,
        });
      }
    }

    const registerData = registerDoc.data() as Record<string, unknown>;
    const registerAfter: Record<string, unknown> = { id: cashRegisterId, ...convertTimestamp<Record<string, unknown>>(registerData) };

    if (payLater && clientRef) {
      // A phone typed at the counter fills a missing one; it never replaces a valid number.
      const savePhone = input.clientPhone && !isValidPhone(clientSnap?.data()?.phone);
      tx.update(clientRef, {
        balance: FieldValue.increment(fiadoAmount),
        ...(savePhone ? { phone: input.clientPhone } : {}),
        updatedAt: nowTs,
      });
    }

    // The register takes what came in at the counter: the whole sale, or a fiado sale's down
    // payment. A fiado sale with nothing paid now adds nothing to it.
    if (!payLater || paidAtSale > 0) {
      const taken = payLater ? downPayments : payments;
      const increments = {
        totalSales: payLater ? paidAtSale : totalAmount,
        totalCash: paymentAmount(taken, "DINHEIRO"),
        totalDebit: paymentAmount(taken, "DEBITO"),
        totalCredit: paymentAmount(taken, "CREDITO"),
        totalPix: paymentAmount(taken, "PIX"),
        salesCount: 1,
      };
      tx.update(
        registerRef,
        Object.fromEntries(Object.entries(increments).map(([field, value]) => [field, FieldValue.increment(value)]))
      );
      for (const [field, value] of Object.entries(increments)) {
        registerAfter[field] = roundMoney(Number(registerAfter[field] || 0) + value);
      }
    }

    const order: CheckoutOrder = {
      id: orderRef.id,
      subtotal,
      discount,
      totalAmount,
      cogsTotal,
      payments,
      ...(change > 0 ? { change } : {}),
      ...(input.customerPhone ? { customerPhone: input.customerPhone } : {}),
      ...(customProductTotal > 0 ? { customProductTotal } : {}),
      cashRegisterId,
      isCancelled: false,
      ...(clientId ? { clientId } : {}),
      ...(clientName ? { clientName } : {}),
      ...(payLater
        ? {
            isPaidLater: true,
            amountPaid: paidAtSale,
            remainingAmount: fiadoAmount,
            ...(paidAtSale > 0 ? { downPayments } : {}),
          }
        : {}),
      createdById: input.createdById,
      createdByName: input.createdByName,
      createdAt: now,
      items: orderItems.map((item, index) => ({ ...item, id: `item-${index}`, orderId: orderRef.id })),
      updatedStock: Array.from(productsById.values()).map((product) => ({
        productId: product.id,
        stock: product.sizes.length > 0 ? product.sizes.reduce((sum, s) => sum + Number(s.stock || 0), 0) : product.stock,
        sizes: product.sizes,
      })),
      register: registerAfter,
    };

    // The key is completed in the same commit as the sale: a retry finds the order, never a
    // half-finished attempt.
    tx.set(idemRef, {
      scope: "checkout",
      ownerId: idempotency.ownerId,
      key: idempotency.key,
      requestHash: idempotency.requestHash,
      status: "COMPLETED",
      response: JSON.parse(JSON.stringify(order)),
      createdAt: now,
      completedAt: now,
      updatedAt: now,
    });

    return { replayed: false as const, order };
  });

  return result;
}
