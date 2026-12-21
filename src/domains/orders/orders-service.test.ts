import { describe, expect, it, vi } from "vitest";
import { OrdersService } from "./orders-service";
import type { OrdersRepository } from "./repository";
import type { CancelOrderCommand, CancellationAuthorizer } from "./types";
import type { FiadoPaymentListEntry } from "./orders-db";
import type { Order } from "@/lib/db-types";
import { HttpError } from "@/lib/api/http-errors";

vi.mock("@/domains/products/products-db", () => ({
  getProductsCached: vi.fn(async () =>
    ["p1", "p2", "p3", "product-1", "product-2"].map((productId) => ({ id: productId, name: `Product ${productId}` }))
  ),
}));

class FakeOrdersRepository implements OrdersRepository {
  getOrdersMock = vi.fn(async (_startDate?: Date, _endDate?: Date): Promise<Order[]> => []);
  getFiadoPaymentsMock = vi.fn(async (_startDate?: Date, _endDate?: Date): Promise<FiadoPaymentListEntry[]> => []);
  cancelOrderMock = vi.fn(
    async (input: Parameters<OrdersRepository["cancelOrder"]>[0]): Promise<Order> => ({
      id: input.orderId,
      subtotal: 100,
      discount: 0,
      totalAmount: 100,
      payments: [],
      createdAt: new Date(),
      isCancelled: true,
    })
  );
  updateOrderMock = vi.fn(
    async (input: {
      orderId: string;
      discount: number;
      payments: Array<{ method: "DINHEIRO" | "DEBITO" | "CREDITO" | "PIX"; amount: number }>;
      actorId: string;
      actorRole: string;
    }): Promise<Order> => ({
      id: input.orderId,
      subtotal: 100,
      discount: input.discount,
      totalAmount: 100 - input.discount,
      payments: input.payments,
      createdAt: new Date(),
    })
  );

  async getOrders(startDate?: Date, endDate?: Date) {
    return this.getOrdersMock(startDate, endDate);
  }
  async getFiadoPayments(startDate?: Date, endDate?: Date) {
    return this.getFiadoPaymentsMock(startDate, endDate);
  }
  async cancelOrder(input: Parameters<OrdersRepository["cancelOrder"]>[0]) {
    return this.cancelOrderMock(input);
  }
  async updateOrder(input: Parameters<OrdersRepository["updateOrder"]>[0]) {
    return this.updateOrderMock(input);
  }
}

const recentAuthTime = Math.floor(Date.now() / 1000);
const staleAuthTime = recentAuthTime - 10 * 60; // 10 minutes ago, outside the 5-minute window

/** Graci typing her login at the counter a moment ago. */
const adminApproval = (overrides: Partial<CancellationAuthorizer> = {}): CancellationAuthorizer => ({
  id: "admin-1",
  name: "Graci",
  role: "ADMIN",
  authTime: recentAuthTime,
  authorizationId: `admin-1_${recentAuthTime}`,
  ...overrides,
});

/** Maria Eduarda, a cashier, is signed in at the register. */
const cashierCancel = (overrides: Partial<CancelOrderCommand> = {}): CancelOrderCommand => ({
  orderId: "order-1",
  actorId: "cashier-1",
  actorRole: "CASHIER",
  authorizer: adminApproval(),
  ...overrides,
});

describe("OrdersService.cancel", () => {
  it("rejects a missing orderId", async () => {
    const service = new OrdersService(new FakeOrdersRepository());
    await expect(service.cancel(cashierCancel({ orderId: "" }))).rejects.toThrow(HttpError);
  });

  it("refuses without an administrator's sign-in", async () => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    await expect(service.cancel(cashierCancel({ authorizer: null }))).rejects.toMatchObject({ statusCode: 403 });
    expect(repo.cancelOrderMock).not.toHaveBeenCalled();
  });

  it("refuses when the login typed in belongs to a cashier (even the one at the counter)", async () => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    await expect(
      service.cancel(cashierCancel({ authorizer: adminApproval({ id: "cashier-1", name: "Maria Eduarda", role: "CASHIER" }) }))
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(repo.cancelOrderMock).not.toHaveBeenCalled();
  });

  it("refuses a stale administrator sign-in", async () => {
    const service = new OrdersService(new FakeOrdersRepository());
    await expect(
      service.cancel(cashierCancel({ authorizer: adminApproval({ authTime: staleAuthTime }) }))
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("refuses an administrator sign-in with no auth time", async () => {
    const service = new OrdersService(new FakeOrdersRepository());
    await expect(
      service.cancel(cashierCancel({ authorizer: adminApproval({ authTime: undefined }) }))
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("lets a cashier cancel with a fresh admin approval, recording both people", async () => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    const result = await service.cancel(cashierCancel({ reason: " lançada em dobro " }));
    expect(repo.cancelOrderMock).toHaveBeenCalledWith({
      orderId: "order-1",
      reason: "lançada em dobro",
      actorId: "cashier-1",
      actorRole: "CASHIER",
      authorizedBy: { id: "admin-1", name: "Graci", role: "ADMIN", authorizationId: `admin-1_${recentAuthTime}` },
    });
    expect(result.isCancelled).toBe(true);
  });

  it("accepts any administrator's approval, not only the person signed in", async () => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    // Admin 1 is signed in; admin 2 types their login. And at a cashier's register, admin 3.
    await service.cancel(
      cashierCancel({
        actorId: "admin-1",
        actorRole: "ADMIN",
        authorizer: adminApproval({ id: "admin-2", name: "Admin Dois", authorizationId: `admin-2_${recentAuthTime}` }),
      })
    );
    await service.cancel(
      cashierCancel({
        authorizer: adminApproval({ id: "admin-3", name: "Admin Três", authorizationId: `admin-3_${recentAuthTime}` }),
      })
    );
    expect(repo.cancelOrderMock.mock.calls.map(([input]) => [input.actorId, input.authorizedBy.id])).toEqual([
      ["admin-1", "admin-2"],
      ["cashier-1", "admin-3"],
    ]);
  });

  it("lets an admin approve on their own session", async () => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    await service.cancel(cashierCancel({ actorId: "admin-1", actorRole: "ADMIN" }));
    expect(repo.cancelOrderMock).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: "admin-1", authorizedBy: expect.objectContaining({ id: "admin-1" }) })
    );
  });

  it("passes the repository's own HttpError through with its status and message", async () => {
    const repo = new FakeOrdersRepository();
    repo.cancelOrderMock.mockRejectedValueOnce(new HttpError(409, "Esta venda já foi cancelada"));
    const service = new OrdersService(repo);

    await expect(service.cancel(cashierCancel())).rejects.toMatchObject({
      statusCode: 409,
      message: "Esta venda já foi cancelada",
    });
  });

  it("does not turn an unexpected repository error into a client-facing message", async () => {
    const repo = new FakeOrdersRepository();
    repo.cancelOrderMock.mockRejectedValueOnce(new Error("firestore internals"));
    const service = new OrdersService(repo);

    const error = await service.cancel(cashierCancel()).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(HttpError);
  });
});

describe("OrdersService.update", () => {
  it("rejects a missing orderId", async () => {
    const service = new OrdersService(new FakeOrdersRepository());
    await expect(
      service.update({ orderId: "", discount: 0, payments: [], actorId: "admin-1", actorRole: "ADMIN" })
    ).rejects.toThrow(HttpError);
  });

  it("calls the repository with the given command", async () => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    const payments = [{ method: "DINHEIRO" as const, amount: 80 }];
    const result = await service.update({ orderId: "order-1", discount: 20, payments, actorId: "admin-1", actorRole: "ADMIN" });
    expect(repo.updateOrderMock).toHaveBeenCalledWith({
      orderId: "order-1",
      discount: 20,
      payments,
      actorId: "admin-1",
      actorRole: "ADMIN",
    });
    expect(result.totalAmount).toBe(80);
  });

  it("passes customerPhone through to the repository", async () => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    await service.update({
      orderId: "order-1",
      discount: 0,
      payments: [],
      customerPhone: "(11) 98765-4321",
      actorId: "admin-1",
      actorRole: "ADMIN",
    });
    expect(repo.updateOrderMock).toHaveBeenCalledWith(
      expect.objectContaining({ customerPhone: "(11) 98765-4321" })
    );
  });
});

describe("OrdersService.list", () => {
  it("enriches each item with product details", async () => {
    const repo = new FakeOrdersRepository();
    repo.getOrdersMock.mockResolvedValueOnce([
      {
        id: "order-1",
        subtotal: 100,
        discount: 0,
        totalAmount: 100,
        payments: [],
        createdAt: new Date(),
        items: [{ id: "item-1", orderId: "order-1", productId: "p1", size: "M", quantity: 1, unitCost: 5, unitPrice: 10, totalCost: 5, totalRevenue: 10, profit: 5 }],
      },
    ]);
    const service = new OrdersService(repo);
    const result = (await service.list({ viewerRole: "ADMIN" })) as Array<{ items: Array<{ product?: { name?: string } }> }>;
    expect(result[0].items[0].product?.name).toBe("Product p1");
  });

  it("converts Firestore-timestamp-like createdAt values in paymentHistory, leaving plain values alone", async () => {
    const repo = new FakeOrdersRepository();
    const asDate = new Date("2026-01-01T00:00:00.000Z");
    repo.getOrdersMock.mockResolvedValueOnce([
      {
        id: "order-1",
        subtotal: 100,
        discount: 0,
        totalAmount: 100,
        payments: [],
        createdAt: new Date(),
        items: [],
        paymentHistory: [
          { amount: 50, createdAt: { toDate: () => asDate } },
          { amount: 50, createdAt: "2026-01-02T00:00:00.000Z" },
        ],
      } as unknown as Order,
    ]);
    const service = new OrdersService(repo);
    const result = (await service.list({ viewerRole: "ADMIN" })) as Array<{ paymentHistory: Array<{ createdAt: unknown }> }>;
    expect(result[0].paymentHistory[0].createdAt).toBe(asDate);
    expect(result[0].paymentHistory[1].createdAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("omits paymentHistory entirely when the order doesn't have one", async () => {
    const repo = new FakeOrdersRepository();
    repo.getOrdersMock.mockResolvedValueOnce([
      { id: "order-1", subtotal: 100, discount: 0, totalAmount: 100, payments: [], createdAt: new Date(), items: [] },
    ]);
    const service = new OrdersService(repo);
    const result = (await service.list({ viewerRole: "ADMIN" })) as Array<Record<string, unknown>>;
    expect("paymentHistory" in result[0]).toBe(false);
  });

  it("treats a missing items array as empty instead of throwing", async () => {
    const repo = new FakeOrdersRepository();
    repo.getOrdersMock.mockResolvedValueOnce([
      { id: "order-1", subtotal: 100, discount: 0, totalAmount: 100, payments: [], createdAt: new Date() } as unknown as Order,
    ]);
    const service = new OrdersService(repo);
    const result = (await service.list({ viewerRole: "ADMIN" })) as Array<{ items: unknown[] }>;
    expect(result[0].items).toEqual([]);
  });

  it("includes fiado payments received in the period alongside orders", async () => {
    const repo = new FakeOrdersRepository();
    repo.getOrdersMock.mockResolvedValueOnce([
      { id: "order-1", subtotal: 100, discount: 0, totalAmount: 100, payments: [], createdAt: new Date(), items: [] },
    ]);
    repo.getFiadoPaymentsMock.mockResolvedValueOnce([
      {
        id: "fiado-payment-mov-1",
        entryType: "fiado_payment",
        createdAt: new Date(),
        totalAmount: 50,
        clientName: "Maria",
        payments: [{ method: "DINHEIRO", amount: 50 }],
        items: [],
        relatedOrderId: "order-0",
      },
    ]);
    const service = new OrdersService(repo);
    const result = (await service.list({ viewerRole: "ADMIN" })) as Array<{ id: string; entryType?: string }>;
    expect(result.map((r) => r.id)).toEqual(["order-1", "fiado-payment-mov-1"]);
    expect(result[1].entryType).toBe("fiado_payment");
  });
});

describe("OrdersService.list — who sees which days", () => {
  // 23:30 on 20 Dec in Brasília (02:30 UTC on the 21st): the store's day is still the 20th.
  const now = new Date("2026-12-21T02:30:00.000Z");
  const dayStart = new Date("2026-12-20T03:00:00.000Z");
  const dayEnd = new Date("2026-12-21T02:59:59.999Z");
  const lastMonth = { startDate: new Date("2026-11-21T03:00:00.000Z"), endDate: dayEnd };

  it("gives a cashier the store's day alone, whatever range was asked for", async () => {
    for (const asked of [lastMonth, {}, { startDate: new Date("2020-01-01T03:00:00.000Z") }]) {
      const repo = new FakeOrdersRepository();
      await new OrdersService(repo).list({ ...asked, viewerRole: "CASHIER", now });
      expect(repo.getOrdersMock).toHaveBeenCalledWith(dayStart, dayEnd);
      expect(repo.getFiadoPaymentsMock).toHaveBeenCalledWith(dayStart, dayEnd);
    }
  });

  it("keeps an unknown role to the day too", async () => {
    const repo = new FakeOrdersRepository();
    await new OrdersService(repo).list({ ...lastMonth, viewerRole: "", now });
    expect(repo.getOrdersMock).toHaveBeenCalledWith(dayStart, dayEnd);
  });

  it.each(["ADMIN", "AUDITOR"])("gives %s the range asked for, or every sale when none is", async (viewerRole) => {
    const repo = new FakeOrdersRepository();
    const service = new OrdersService(repo);
    await service.list({ ...lastMonth, viewerRole, now });
    expect(repo.getOrdersMock).toHaveBeenLastCalledWith(lastMonth.startDate, lastMonth.endDate);
    expect(repo.getFiadoPaymentsMock).toHaveBeenLastCalledWith(lastMonth.startDate, lastMonth.endDate);

    await service.list({ viewerRole, now });
    expect(repo.getOrdersMock).toHaveBeenLastCalledWith(undefined, undefined);
  });
});
