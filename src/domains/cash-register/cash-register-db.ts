import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import type { CashRegister, FinancialMovementPaymentMethod, Order, PaymentMethod } from "@/lib/db-types";
import { HttpError } from "@/lib/api/http-errors";
import { roundMoney } from "@/lib/money";
import { convertTimestamp } from "@/domains/shared/firestore-serializers";
import { createFinancialAuditLog } from "@/domains/financial/financial-db";
import { toCompetencyMonth } from "@/lib/dates";
import {
  expectedRegisterCash,
  registerCashDifference,
  type RegisterCashTotals,
} from "@/domains/cash-register/register-difference";

type CashAdjustmentType = "SUPPLY" | "WITHDRAWAL";

type FiadoPaymentMovement = {
  id: string;
  type?: string;
  amount?: number;
  paymentMethod?: FinancialMovementPaymentMethod;
  occurredAt?: Date;
  metadata?: Record<string, unknown>;
};

function mapFinancialToOrderPaymentMethod(method?: FinancialMovementPaymentMethod): PaymentMethod["method"] {
  if (method === "cash") return "DINHEIRO";
  if (method === "pix") return "PIX";
  if (method === "credit") return "CREDITO";
  return "DEBITO";
}

export async function getOpenCashRegister(userId: string): Promise<CashRegister | null> {
  const snapshot = await adminDb
    .collection("cashRegisters")
    .where("userId", "==", userId)
    .where("status", "==", "OPEN")
    .limit(1)
    .get();

  if (snapshot.empty) return null;
  const doc = snapshot.docs[0];
  return { id: doc.id, ...convertTimestamp<Omit<CashRegister, "id">>(doc.data()) };
}

// A marker doc at a natural key (userId) makes "does this user already have an open
// register" a race-safe tx.create instead of a separate check-then-act query — two
// concurrent "open" requests for the same user can no longer both pass the check.
function openRegisterMarkerRef(userId: string) {
  return adminDb.collection("openCashRegisterMarkers").doc(userId);
}

export async function openCashRegister(
  userId: string,
  userName: string,
  openingBalance: number
): Promise<CashRegister> {
  const now = new Date();
  const nowTs = Timestamp.fromDate(now);
  const registerRef = adminDb.collection("cashRegisters").doc();
  const markerRef = openRegisterMarkerRef(userId);

  const registerData = {
    userId,
    userName,
    openedAt: nowTs,
    closedAt: null,
    openingBalance,
    closingBalance: null,
    status: "OPEN" as const,
    totalSales: 0,
    totalCash: 0,
    totalDebit: 0,
    totalCredit: 0,
    totalPix: 0,
    totalCashSupply: 0,
    totalCashWithdrawal: 0,
    salesCount: 0,
    totalExchangeDifferenceIn: 0,
    exchangeDifferenceCount: 0,
  };

  await adminDb.runTransaction(async (tx) => {
    const markerSnap = await tx.get(markerRef);
    if (markerSnap.exists) {
      throw new HttpError(400, "Já existe um caixa aberto");
    }

    tx.create(markerRef, { registerId: registerRef.id, userId, openedAt: nowTs });
    tx.set(registerRef, registerData);
  });

  return {
    id: registerRef.id,
    ...registerData,
    openedAt: now,
    closedAt: null,
  };
}

export async function closeCashRegister(
  registerId: string,
  closingBalance: number,
  differenceNote?: string
): Promise<CashRegister> {
  const now = new Date();
  const registerRef = adminDb.collection("cashRegisters").doc(registerId);

  await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(registerRef);
    if (!snap.exists) {
      throw new HttpError(404, "Caixa não encontrado");
    }
    const data = snap.data() as { userId?: string; status?: string } & RegisterCashTotals;
    if (data.status !== "OPEN") {
      throw new HttpError(400, "Este caixa já foi fechado");
    }

    // The comparison is frozen at closing time, so the differences report reads what the
    // operator saw even if the register's totals are corrected later.
    tx.update(registerRef, {
      closedAt: Timestamp.fromDate(now),
      closingBalance,
      expectedCash: expectedRegisterCash(data),
      cashDifference: registerCashDifference(data, closingBalance),
      ...(differenceNote ? { differenceNote } : {}),
      status: "CLOSED",
    });

    if (data.userId) {
      tx.delete(openRegisterMarkerRef(data.userId));
    }
  });

  const doc = await registerRef.get();
  return { id: doc.id, ...convertTimestamp<Omit<CashRegister, "id">>(doc.data()!) };
}

export async function applyCashRegisterAdjustment(input: {
  registerId: string;
  type: CashAdjustmentType;
  amount: number;
  note?: string;
  actorId: string;
  actorRole: string;
}): Promise<CashRegister> {
  const amount = roundMoney(Number(input.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new HttpError(400, "Valor da movimentação deve ser maior que zero");
  }

  const registerRef = adminDb.collection("cashRegisters").doc(input.registerId);
  const now = new Date();

  await adminDb.runTransaction(async (tx) => {
    const registerSnap = await tx.get(registerRef);
    if (!registerSnap.exists) {
      throw new HttpError(404, "Caixa não encontrado");
    }

    const data = registerSnap.data() as {
      status?: string;
      openingBalance?: number;
      totalCash?: number;
      totalCashSupply?: number;
      totalCashWithdrawal?: number;
    };

    if (data.status !== "OPEN") {
      throw new HttpError(400, "Caixa não está aberto");
    }

    const openingBalance = Number(data.openingBalance || 0);
    const totalCash = Number(data.totalCash || 0);
    const totalCashSupply = Number(data.totalCashSupply || 0);
    const totalCashWithdrawal = Number(data.totalCashWithdrawal || 0);
    const availableCash = openingBalance + totalCash + totalCashSupply - totalCashWithdrawal;

    if (input.type === "WITHDRAWAL" && amount > availableCash) {
      throw new HttpError(400, "Saldo em dinheiro insuficiente para sangria");
    }

    tx.update(registerRef, {
      ...(input.type === "SUPPLY"
        ? { totalCashSupply: FieldValue.increment(amount) }
        : { totalCashWithdrawal: FieldValue.increment(amount) }),
    });

    // Written inside the same transaction as the register update — previously this was a
    // separate call after the transaction committed, so a crash in between left the
    // register adjusted with no audit trail.
    await createFinancialAuditLog(
      {
        action: "MANUAL_ADJUSTMENT",
        actorId: input.actorId,
        actorRole: input.actorRole,
        occurredAt: now,
        competencyMonth: toCompetencyMonth(now),
        relatedEntity: { kind: "cashRegister", id: input.registerId },
        payload: {
          adjustmentType: input.type,
          amount,
          note: input.note || null,
        },
      },
      tx
    );
  });

  const updatedDoc = await registerRef.get();
  return { id: updatedDoc.id, ...convertTimestamp<Omit<CashRegister, "id">>(updatedDoc.data()!) };
}

export async function getCashRegisterOrders(registerId: string): Promise<Order[]> {
  const register = await adminDb.collection("cashRegisters").doc(registerId).get();
  if (!register.exists) return [];

  const registerData = register.data()!;
  const openedAt = registerData.openedAt;
  const closedAt = registerData.closedAt || Timestamp.now();

  const snapshot = await adminDb
    .collection("orders")
    .where("createdAt", ">=", openedAt)
    .where("createdAt", "<=", closedAt)
    .get();

  const fiadoMovementsSnapshot = await adminDb
    .collection("financialMovements")
    .where("occurredAt", ">=", openedAt)
    .where("occurredAt", "<=", closedAt)
    .get();

  const fiadoPaymentEntries: Order[] = fiadoMovementsSnapshot.docs
    .map((doc) => ({
      id: doc.id,
      ...convertTimestamp<Record<string, unknown>>(doc.data()),
    }) as FiadoPaymentMovement)
    .filter((movement) => movement.type === "FIADO_PAYMENT")
    .filter((movement) => {
      const metadata = movement.metadata as Record<string, unknown> | undefined;
      // A fiado sale's down payment is listed with the sale itself, below.
      if (metadata?.atSale === true) return false;
      const movementRegisterId = String(metadata?.cashRegisterId || "").trim();
      const movementReceiverId = String(metadata?.receivedByUserId || "").trim();
      return movementRegisterId === registerId || movementReceiverId === registerData.userId;
    })
    .map((movement) => {
      const metadata = movement.metadata as Record<string, unknown> | undefined;
      const amount = Number(movement.amount || 0);
      const description = String(metadata?.description || "Pagamento").trim();
      const paymentMethod = mapFinancialToOrderPaymentMethod(
        movement.paymentMethod as FinancialMovementPaymentMethod | undefined
      );
      const occurredAt = movement.occurredAt instanceof Date ? movement.occurredAt : new Date();

      return {
        id: `fiado-payment-${movement.id}`,
        subtotal: amount,
        discount: 0,
        totalAmount: amount,
        payments: [{ method: paymentMethod, amount }],
        clientName: description,
        createdAt: occurredAt,
      } as Order;
    });

  // Fetch exchange differences added to this cash register
  const exchangeDiffSnapshot = await adminDb
    .collection("exchanges")
    .where("addedToCashRegisterId", "==", registerId)
    .where("addedToCashRegisterSales", "==", true)
    .get();

  const exchangeDiffEntries: Order[] = exchangeDiffSnapshot.docs.map((doc) => {
    const data = convertTimestamp<Record<string, unknown>>(doc.data());
    const difference = Number(data.difference || 0);
    const paymentMethod = data.paymentMethod as string | undefined;
    const mappedMethod = mapFinancialToOrderPaymentMethod(
      paymentMethod as FinancialMovementPaymentMethod | undefined
    );
    const addedAt = data.addedToCashRegisterSalesAt instanceof Date
      ? data.addedToCashRegisterSalesAt
      : new Date();

    return {
      id: `exchange-diff-${doc.id}`,
      subtotal: difference,
      discount: 0,
      totalAmount: difference,
      payments: [{ method: mappedMethod, amount: difference }],
      clientName: "Diferença de troca",
      createdAt: addedAt,
    } as Order;
  });

  // The time window alone would also pick up other operators' sales made while this register
  // was open, and sales cancelled since. A sale belongs to this register when it was stamped
  // with it; sales from before that stamp existed fall back to who made them.
  const orders = snapshot.docs
    .map((doc) => ({
      id: doc.id,
      ...convertTimestamp<Omit<Order, "id">>(doc.data()),
    }))
    .filter((order) => {
      if (order.isCancelled === true) return false;
      if (order.cashRegisterId) return order.cashRegisterId === registerId;
      return !order.createdById || order.createdById === registerData.userId;
    });

  return [...orders, ...fiadoPaymentEntries, ...exchangeDiffEntries].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}
