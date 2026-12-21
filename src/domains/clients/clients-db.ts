import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import type { Client, FiadoPayment, Order, OrderItem, PaymentMethod } from "@/lib/db-types";
import { convertTimestamp } from "@/domains/shared/firestore-serializers";
import { isZeroMoney, roundMoney } from "@/lib/money";
import { verifyAdminPassword } from "@/lib/admin-password";
import { assertFinancialMonthOpenTx, toCompetencyMonth } from "@/domains/financial/financial-db";
import { HttpError, closedMonthError } from "@/lib/api/http-errors";
import { formatStoreDate } from "@/lib/dates";

function mapOrderPaymentMethodToFinancial(method: PaymentMethod["method"]): "cash" | "pix" | "credit" | "debit" {
  if (method === "DINHEIRO") return "cash";
  if (method === "PIX") return "pix";
  if (method === "CREDITO") return "credit";
  return "debit";
}

function mapOrderPaymentMethodToCashRegisterField(
  method: PaymentMethod["method"]
): "totalCash" | "totalPix" | "totalCredit" | "totalDebit" {
  if (method === "DINHEIRO") return "totalCash";
  if (method === "PIX") return "totalPix";
  if (method === "CREDITO") return "totalCredit";
  return "totalDebit";
}

export async function getClients(): Promise<Client[]> {
  const snapshot = await adminDb.collection("clients").orderBy("name").get();
  return snapshot.docs.map((doc) => ({
    id: doc.id,
    ...convertTimestamp<Omit<Client, "id">>(doc.data()),
  }));
}

export async function getClient(id: string): Promise<Client | null> {
  const doc = await adminDb.collection("clients").doc(id).get();
  if (!doc.exists) return null;
  return {
    id: doc.id,
    ...convertTimestamp<Omit<Client, "id">>(doc.data()!),
  };
}

/** Fields the request left out stay as they are: Firestore refuses `undefined` values. */
function definedFields<T extends object>(data: T): Partial<T> {
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) as Partial<T>;
}

export async function createClient(
  data: Omit<Client, "id" | "createdAt" | "updatedAt" | "balance">
): Promise<Client> {
  const now = new Date();
  const docRef = await adminDb.collection("clients").add({
    ...definedFields(data),
    balance: 0,
    createdAt: Timestamp.fromDate(now),
    updatedAt: Timestamp.fromDate(now),
  });
  return { id: docRef.id, ...data, balance: 0, createdAt: now, updatedAt: now };
}

export async function updateClient(
  id: string,
  data: Partial<Omit<Client, "id" | "createdAt" | "updatedAt">>
): Promise<void> {
  await adminDb.collection("clients").doc(id).update({
    ...definedFields(data),
    updatedAt: Timestamp.fromDate(new Date()),
  });
}

export async function deleteClient(id: string): Promise<void> {
  await adminDb.collection("clients").doc(id).delete();
}

export async function getClientPendingOrders(clientId: string): Promise<Order[]> {
  const snapshot = await adminDb
    .collection("orders")
    .where("clientId", "==", clientId)
    .where("isPaidLater", "==", true)
    .get();

  const orders = snapshot.docs.map((doc) => ({
    id: doc.id,
    ...convertTimestamp<Omit<Order, "id">>(doc.data()),
  }));

  const pendingOrders = orders.filter((order) => {
    if (order.isCancelled === true) return false;
    if (typeof order.remainingAmount === "number") return order.remainingAmount > 0 && !isZeroMoney(order.remainingAmount);
    return true;
  });

  if (pendingOrders.length === 0) return [];

  // Fetch all order items in batched "in" queries (max 30 values each) instead of one
  // query per order, then all product names via getAll instead of one get() per item —
  // turns N+1 (and N*M) sequential round-trips into a handful of batched reads.
  const orderIds = pendingOrders.map((order) => order.id);
  const itemsByOrderId = new Map<string, Array<{ id: string } & Omit<OrderItem, "id">>>();
  for (let i = 0; i < orderIds.length; i += 30) {
    const chunk = orderIds.slice(i, i + 30);
    const itemsSnapshot = await adminDb.collection("orderItems").where("orderId", "in", chunk).get();
    for (const itemDoc of itemsSnapshot.docs) {
      const itemData = convertTimestamp<Omit<OrderItem, "id">>(itemDoc.data());
      const list = itemsByOrderId.get(itemData.orderId) ?? [];
      list.push({ id: itemDoc.id, ...itemData });
      itemsByOrderId.set(itemData.orderId, list);
    }
  }

  const productIds = Array.from(new Set(Array.from(itemsByOrderId.values()).flat().map((item) => item.productId)));
  const productNameById = new Map<string, string>();
  if (productIds.length > 0) {
    const productDocs = await adminDb.getAll(...productIds.map((id) => adminDb.collection("products").doc(id)));
    for (const doc of productDocs) {
      productNameById.set(doc.id, doc.exists ? String(doc.data()?.name || "Produto removido") : "Produto removido");
    }
  }

  return pendingOrders.map((order) => {
    const itemsWithProductName = (itemsByOrderId.get(order.id) ?? []).map((item) => ({
      ...item,
      productName: productNameById.get(item.productId) || "Produto removido",
    }));

    const paymentHistory: FiadoPayment[] = Array.isArray(order.paymentHistory)
      ? (order.paymentHistory as unknown as Array<{
          id: string;
          amount: number;
          method: PaymentMethod["method"];
          createdAt: unknown;
          receivedByUserName?: string;
          atSale?: boolean;
        }>).map((entry) => ({
          id: entry.id,
          amount: entry.amount,
          method: entry.method,
          ...(entry.receivedByUserName ? { receivedByUserName: entry.receivedByUserName } : {}),
          ...(entry.atSale ? { atSale: true } : {}),
          createdAt:
            entry.createdAt && typeof entry.createdAt === "object" && "toDate" in (entry.createdAt as object)
              ? (entry.createdAt as { toDate: () => Date }).toDate()
              : new Date(String(entry.createdAt || "")),
        }))
      : [];

    return {
      ...order,
      items: itemsWithProductName,
      paymentHistory,
    };
  });
}

export async function applyCascadingFiadoPayment(
  clientId: string,
  paymentAmount: number,
  method: PaymentMethod["method"],
  receivedByUserId?: string,
  receivedByUserName?: string
) {
  const { applyCascadingFiadoPayment: applyCascadingPayment } = await import("./fiado-payment");
  return applyCascadingPayment(clientId, paymentAmount, method, receivedByUserId, receivedByUserName);
}

export async function correctClientDebt(
  clientId: string,
  correctionAmount: number,
  adminPassword: string,
  reason: string
): Promise<void> {
  if (!(await verifyAdminPassword(adminPassword))) {
    throw new HttpError(403, "Senha de administrador inválida");
  }

  return applyClientDebtCorrection(clientId, correctionAmount, reason);
}

/**
 * The transactional core of a debt correction, split out from correctClientDebt so the admin
 * password check (a separate concern) doesn't need to be re-verified or bypassed to exercise
 * this logic directly (e.g. from tests).
 */
export async function applyClientDebtCorrection(
  clientId: string,
  rawCorrectionAmount: number,
  reason: string
): Promise<void> {
  const correctionAmount = roundMoney(rawCorrectionAmount);
  if (!correctionAmount || correctionAmount === 0) {
    throw new HttpError(400, "O valor da correção deve ser diferente de zero");
  }

  if (!reason || reason.trim().length === 0) {
    throw new HttpError(400, "Informe o motivo da correção");
  }

  const clientRef = adminDb.collection("clients").doc(clientId);
  const now = new Date();
  const nowTs = Timestamp.fromDate(now);

  // Build the orders query outside the transaction (equality filters only, no composite index needed).
  // Cancelled orders are skipped in memory: checkout never wrote isCancelled until recently, and
  // an equality filter on it silently matched none of those orders.
  const ordersQuery = adminDb
    .collection("orders")
    .where("clientId", "==", clientId)
    .where("isPaidLater", "==", true);

  await adminDb.runTransaction(async (tx) => {
    // ALL READS FIRST
    const clientSnap = await tx.get(clientRef);
    if (!clientSnap.exists) {
      throw new HttpError(404, "Cliente não encontrado");
    }

    const clientData = clientSnap.data();
    const currentBalance = roundMoney(Number(clientData?.balance || 0));
    const newBalance = roundMoney(currentBalance + correctionAmount);

    // Don't allow correction that would leave negative balance (unless it's actually reducing debt)
    if (correctionAmount > 0 && newBalance < 0) {
      throw new HttpError(400, "A correção deixaria o saldo do cliente negativo");
    }

    const ordersToUpdate: Array<{
      ref: FirebaseFirestore.DocumentReference;
      currentRemaining: number;
      currentPaid: number;
      correctionToOrder: number;
      newRemaining: number;
      newPaid: number;
      isFullyPaid: boolean;
      revenueMovementRef?: FirebaseFirestore.DocumentReference;
    }> = [];

    if (correctionAmount < 0) {
      const ordersSnap = await tx.get(ordersQuery);
      let remainingToCorrect = Math.abs(correctionAmount);

      const sortedDocs = ordersSnap.docs
        .map((doc) => ({ doc, data: convertTimestamp<Order>(doc.data()!) }))
        .filter(({ data }) => data.isCancelled !== true)
        .sort((a, b) => {
          const dateA = a.data.createdAt ? new Date(a.data.createdAt).getTime() : 0;
          const dateB = b.data.createdAt ? new Date(b.data.createdAt).getTime() : 0;
          return dateA - dateB;
        });

      for (const { doc: orderDoc, data: order } of sortedDocs) {
        if (remainingToCorrect <= 0) break;

        const currentRemaining = roundMoney(
          typeof order.remainingAmount === "number" ? order.remainingAmount : order.totalAmount
        );

        if (currentRemaining <= 0) continue;

        // This correction will reduce the order's SALE_REVENUE movement (see below) —
        // block it if that order's competency month is already closed, so the frozen
        // financialClosures snapshot for that month can't silently diverge.
        const orderCreatedAt = order.createdAt instanceof Date ? order.createdAt : new Date(order.createdAt);
        const orderMonth = toCompetencyMonth(orderCreatedAt);
        const closureSnap = await tx.get(adminDb.collection("financialClosures").doc(orderMonth));
        if (closureSnap.exists) {
          throw closedMonthError(orderMonth);
        }

        const correctionToOrder = roundMoney(Math.min(remainingToCorrect, currentRemaining));
        const newRemaining = roundMoney(currentRemaining - correctionToOrder);
        const currentPaid = typeof order.amountPaid === "number" ? order.amountPaid : 0;
        const newPaid = roundMoney(currentPaid + correctionToOrder);
        const isFullyPaid = isZeroMoney(newRemaining);

        ordersToUpdate.push({
          ref: orderDoc.ref,
          currentRemaining,
          currentPaid,
          correctionToOrder,
          newRemaining,
          newPaid,
          isFullyPaid,
        });

        remainingToCorrect = roundMoney(remainingToCorrect - correctionToOrder);
      }

      // A debt write-off means this revenue will never be collected — find each affected
      // order's SALE_REVENUE movement now (still within the read phase) so it can be reduced
      // below, otherwise commission keeps being paid on money that was formally forgiven.
      for (const item of ordersToUpdate) {
        const revenueMovementSnap = await tx.get(
          adminDb
            .collection("financialMovements")
            .where("type", "==", "SALE_REVENUE")
            .where("relatedEntity.id", "==", item.ref.id)
            .limit(1)
        );
        item.revenueMovementRef = revenueMovementSnap.docs[0]?.ref;
      }
    }

    // ALL WRITES AFTER ALL READS
    tx.update(clientRef, {
      balance: FieldValue.increment(correctionAmount),
      updatedAt: nowTs,
    });

    const auditRef = adminDb.collection("debtCorrections").doc();
    tx.set(auditRef, {
      clientId,
      clientName: clientData?.name || "Cliente",
      correctionAmount,
      previousBalance: currentBalance,
      newBalance,
      reason: reason.trim(),
      adminPassword: "***",
      createdAt: nowTs,
      competencyMonth: toCompetencyMonth(now),
    });

    for (const order of ordersToUpdate) {
      const correctionRecord = {
        id: `correction_${Date.now()}_${order.ref.id}`,
        amount: order.correctionToOrder,
        method: "CORRECAO_ADMIN" as const,
        createdAt: nowTs,
      };

      tx.update(order.ref, {
        amountPaid: order.newPaid,
        remainingAmount: order.newRemaining,
        paymentHistory: FieldValue.arrayUnion(correctionRecord),
        ...(order.isFullyPaid ? { paidAt: nowTs } : {}),
      });

      if (order.revenueMovementRef) {
        tx.update(order.revenueMovementRef, {
          amount: FieldValue.increment(-order.correctionToOrder),
          "metadata.writtenOffAmount": FieldValue.increment(order.correctionToOrder),
          "metadata.lastDebtCorrectionAt": nowTs,
        });
      }
    }
  });
}

export async function applyFiadoPayment(
  clientId: string,
  orderId: string,
  rawAmount: number,
  method: PaymentMethod["method"],
  receivedByUserId?: string,
  receivedByUserName?: string
): Promise<void> {
  const amount = roundMoney(rawAmount);
  if (!amount || amount <= 0) {
    throw new HttpError(400, "O valor do pagamento deve ser maior que zero");
  }

  const orderRef = adminDb.collection("orders").doc(orderId);
  const clientRef = adminDb.collection("clients").doc(clientId);

  await adminDb.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new HttpError(404, "Venda não encontrada");
    }

    const order = convertTimestamp<Order>(orderSnap.data()!);
    if (!order.isPaidLater) {
      throw new HttpError(400, "Esta venda não é fiado");
    }
    if (order.clientId !== clientId) {
      throw new HttpError(400, "Esta venda não pertence a este cliente");
    }

    const clientSnap = await tx.get(clientRef);
    if (!clientSnap.exists) {
      throw new HttpError(404, "Cliente não encontrado");
    }
    const clientName = String(clientSnap.data()?.name || order.clientName || "Cliente").trim();

    const currentPaid = typeof order.amountPaid === "number" ? order.amountPaid : order.paidAt ? order.totalAmount : 0;
    const currentRemaining = roundMoney(
      typeof order.remainingAmount === "number" ? order.remainingAmount : order.paidAt ? 0 : order.totalAmount
    );

    if (currentRemaining <= 0) {
      throw new HttpError(409, "Esta venda já está quitada");
    }

    const appliedAmount = roundMoney(Math.min(amount, currentRemaining));
    const nextPaid = roundMoney(currentPaid + appliedAmount);
    const nextRemaining = roundMoney(Math.max(0, currentRemaining - appliedAmount));
    const now = new Date();
    await assertFinancialMonthOpenTx(tx, now);
    const nowTs = Timestamp.fromDate(now);

    // Cash register lookup must happen here, before any tx.update/tx.set below — Firestore
    // transactions require all reads to complete before any writes are queued.
    const safeReceivedByUserId = String(receivedByUserId || "").trim();
    const safeReceivedByUserName = String(receivedByUserName || "").trim();
    let cashRegisterId: string | null = null;
    let registerDocRef: FirebaseFirestore.DocumentReference | null = null;
    if (safeReceivedByUserId) {
      const openRegisterQuery = adminDb
        .collection("cashRegisters")
        .where("userId", "==", safeReceivedByUserId)
        .where("status", "==", "OPEN")
        .limit(1);
      const openRegisterSnapshot = await tx.get(openRegisterQuery);
      if (!openRegisterSnapshot.empty) {
        registerDocRef = openRegisterSnapshot.docs[0].ref;
        cashRegisterId = openRegisterSnapshot.docs[0].id;
      }
    }

    // ALL WRITES AFTER ALL READS
    const payment: Omit<FiadoPayment, "createdAt"> & { createdAt: FirebaseFirestore.Timestamp } = {
      id: `pay_${Date.now()}`,
      amount: appliedAmount,
      method,
      ...(safeReceivedByUserId && { receivedByUserId: safeReceivedByUserId }),
      ...(safeReceivedByUserName && { receivedByUserName: safeReceivedByUserName }),
      createdAt: nowTs,
    };

    tx.update(orderRef, {
      amountPaid: nextPaid,
      remainingAmount: nextRemaining,
      paymentHistory: FieldValue.arrayUnion(payment),
      ...(nextRemaining === 0 ? { paidAt: nowTs } : {}),
    });

    tx.update(clientRef, {
      balance: FieldValue.increment(-appliedAmount),
      updatedAt: nowTs,
    });

    if (registerDocRef) {
      const paymentField = mapOrderPaymentMethodToCashRegisterField(method);
      tx.update(registerDocRef, {
        totalSales: FieldValue.increment(appliedAmount),
        [paymentField]: FieldValue.increment(appliedAmount),
        salesCount: FieldValue.increment(1),
      });
    }

    const movementRef = adminDb.collection("financialMovements").doc();
    const orderDate = order.createdAt instanceof Date ? order.createdAt : new Date();
    const orderDateStr = formatStoreDate(orderDate);
    const description = `Pagamento compra ${orderDateStr} de ${clientName}`;
    tx.set(movementRef, {
      type: "FIADO_PAYMENT",
      direction: "IN",
      amount: appliedAmount,
      paymentMethod: mapOrderPaymentMethodToFinancial(method),
      relatedEntity: { kind: "order", id: orderId },
      occurredAt: nowTs,
      competencyMonth: toCompetencyMonth(now),
      createdBy: clientId,
      metadata: {
        clientId,
        clientName,
        description,
        orderDate: orderDateStr,
        receivedByUserId: safeReceivedByUserId || null,
        receivedByUserName: safeReceivedByUserName || null,
        cashRegisterId,
      },
    });
  });
}

export async function removeFiadoOrderItem(
  clientId: string,
  orderId: string,
  orderItemId: string
): Promise<void> {
  const orderRef = adminDb.collection("orders").doc(orderId);
  const clientRef = adminDb.collection("clients").doc(clientId);
  const orderItemRef = adminDb.collection("orderItems").doc(orderItemId);

  await adminDb.runTransaction(async (tx) => {
    const [orderSnap, clientSnap, orderItemSnap] = await Promise.all([
      tx.get(orderRef),
      tx.get(clientRef),
      tx.get(orderItemRef),
    ]);

    if (!orderSnap.exists) {
      throw new HttpError(404, "Venda não encontrada");
    }
    if (!clientSnap.exists) {
      throw new HttpError(404, "Cliente não encontrado");
    }
    if (!orderItemSnap.exists) {
      throw new HttpError(404, "Item da venda não encontrado");
    }

    const order = convertTimestamp<Order>(orderSnap.data()!);
    if (!order.isPaidLater) {
      throw new HttpError(400, "Esta venda não é fiado");
    }
    if (order.clientId !== clientId) {
      throw new HttpError(400, "Esta venda não pertence a este cliente");
    }

    const orderItem = convertTimestamp<OrderItem>(orderItemSnap.data()!);
    if (orderItem.orderId !== orderId) {
      throw new HttpError(400, "Este item não pertence a esta venda");
    }

    if (order.isCancelled === true) {
      throw new HttpError(409, "Esta venda já foi cancelada");
    }

    const productRef = adminDb.collection("products").doc(orderItem.productId);
    const productSnap = await tx.get(productRef);

    // Removing an item changes the sale's revenue and cost, so a closed month stays closed here too.
    const orderCreatedAt = order.createdAt instanceof Date ? order.createdAt : new Date(order.createdAt);
    const orderMonth = toCompetencyMonth(orderCreatedAt);
    const closureSnap = await tx.get(adminDb.collection("financialClosures").doc(orderMonth));
    if (closureSnap.exists) {
      throw closedMonthError(orderMonth);
    }

    const [saleMovementSnap, cogsMovementSnap] = await Promise.all([
      tx.get(
        adminDb
          .collection("financialMovements")
          .where("type", "==", "SALE_REVENUE")
          .where("relatedEntity.id", "==", orderId)
          .limit(1)
      ),
      tx.get(
        adminDb
          .collection("financialMovements")
          .where("type", "==", "COGS")
          .where("relatedEntity.id", "==", orderId)
          .limit(1)
      ),
    ]);

    const removedRevenue = roundMoney(Number(orderItem.totalRevenue || orderItem.unitPrice * orderItem.quantity || 0));
    const removedCost = roundMoney(Number(orderItem.totalCost || orderItem.unitCost * orderItem.quantity || 0));

    const currentTotal = roundMoney(Number(order.totalAmount || 0));
    const currentPaid = roundMoney(typeof order.amountPaid === "number" ? order.amountPaid : order.paidAt ? currentTotal : 0);
    const currentSubtotal = roundMoney(
      typeof order.subtotal === "number" ? order.subtotal : currentTotal + Number(order.discount || 0)
    );
    const currentCogs = roundMoney(Number(order.cogsTotal || 0));

    // The item leaves at the price it was actually sold for: the sale's discount (e.g. the
    // progressive 3-for discount) is shared across its items, so removing one takes back only
    // its share of the total, not its full shelf price.
    const netShare = currentSubtotal > 0 ? currentTotal / currentSubtotal : 1;
    const removedNet = roundMoney(Math.min(currentTotal, removedRevenue * netShare));

    const nextSubtotal = roundMoney(Math.max(0, currentSubtotal - removedRevenue));
    const nextTotal = roundMoney(Math.max(0, currentTotal - removedNet));
    const nextDiscount = roundMoney(Math.max(0, nextSubtotal - nextTotal));
    const nextCogs = roundMoney(Math.max(0, currentCogs - removedCost));
    const nextPaid = roundMoney(Math.min(currentPaid, nextTotal));
    const nextRemaining = roundMoney(Math.max(0, nextTotal - nextPaid));
    // The client now owes `removedNet` less in total: off what was still open, and anything
    // already paid beyond the new total becomes credit (a negative balance).
    const clientBalanceDelta = -removedNet;
    const nowTs = Timestamp.fromDate(new Date());

    tx.update(orderRef, {
      subtotal: nextSubtotal,
      discount: nextDiscount,
      totalAmount: nextTotal,
      cogsTotal: nextCogs,
      amountPaid: nextPaid,
      remainingAmount: nextRemaining,
      paidAt: nextRemaining === 0 ? nowTs : null,
    });

    tx.update(clientRef, {
      balance: FieldValue.increment(clientBalanceDelta),
      updatedAt: nowTs,
    });

    const saleMovement = saleMovementSnap.docs[0];
    if (saleMovement && removedNet > 0) {
      tx.update(saleMovement.ref, {
        amount: FieldValue.increment(-removedNet),
        "metadata.subtotal": nextSubtotal,
        "metadata.discount": nextDiscount,
        "metadata.removedItemsAmount": FieldValue.increment(removedNet),
      });
    }
    const cogsMovement = cogsMovementSnap.docs[0];
    if (cogsMovement && removedCost > 0) {
      tx.update(cogsMovement.ref, { amount: FieldValue.increment(-removedCost) });
    }

    if (productSnap.exists) {
      const productData = productSnap.data() as {
        stock?: number;
        sizes?: Array<{ size: string; stock: number }>;
      };

      const safeSize = String(orderItem.size || "").trim();
      const sizes = Array.isArray(productData.sizes) ? productData.sizes : [];
      const sizeIndex = safeSize ? sizes.findIndex((entry) => entry.size === safeSize) : -1;
      let nextSizes = sizes;

      if (safeSize) {
        if (sizeIndex >= 0) {
          nextSizes = sizes.map((entry, index) =>
            index === sizeIndex
              ? { ...entry, stock: Number(entry.stock || 0) + orderItem.quantity }
              : entry
          );
        } else {
          nextSizes = [...sizes, { size: safeSize, stock: orderItem.quantity }];
        }
      }

      tx.update(productRef, {
        stock: FieldValue.increment(orderItem.quantity),
        ...(safeSize ? { sizes: nextSizes } : {}),
        updatedAt: nowTs,
      });
    }

    tx.delete(orderItemRef);
  });
}
