import { HttpError } from "@/lib/api/http-errors";
import { getProductsCached } from "@/domains/products/products-db";
import type { OrdersRepository } from "@/domains/orders/repository";
import { visibleSalesRange } from "@/domains/orders/sales-visibility";
import type { CancelOrderCommand, ListOrdersQuery, UpdateOrderCommand } from "@/domains/orders/types";
import type { Order } from "@/lib/db-types";

const RECENT_AUTH_WINDOW_SECONDS = 5 * 60;

export class OrdersService {
  constructor(private readonly repository: OrdersRepository) {}

  async list(query: ListOrdersQuery): Promise<unknown[]> {
    // A cashier sees the day's sales only: the sales and the fiado receipts both keep to it.
    const { startDate, endDate } = visibleSalesRange(query.viewerRole, query, query.now);
    const [orders, fiadoPayments] = await Promise.all([
      this.repository.getOrders(startDate, endDate),
      this.repository.getFiadoPayments(startDate, endDate),
    ]);
    // Names and SKUs come from the cached catalogue: no extra database round trip per listing.
    const productsById = new Map((await getProductsCached()).map((product) => [product.id, product]));

    const enrichedOrders = await Promise.all(
      orders.map(async (order) => {
        // Only what the Vendas screen shows: the full product (sizes, signed photo URL…) made
        // the 30-day list several times heavier than the sales themselves.
        const itemsWithDetails = (order.items || []).map((item) => {
          const product = productsById.get(item.productId);
          return {
            ...item,
            product: product ? { id: product.id, name: product.name, sku: product.sku } : null,
          };
        });

        const paymentHistory = Array.isArray((order as unknown as { paymentHistory?: unknown }).paymentHistory)
          ? (order as unknown as { paymentHistory: Array<{ createdAt?: unknown }> }).paymentHistory.map((p) => ({
              ...p,
              createdAt:
                p.createdAt && typeof p.createdAt === "object" && "toDate" in (p.createdAt as object)
                  ? (p.createdAt as { toDate: () => Date }).toDate()
                  : p.createdAt,
            }))
          : undefined;

        return { ...order, items: itemsWithDetails, ...(paymentHistory ? { paymentHistory } : {}) };
      })
    );

    return [...enrichedOrders, ...fiadoPayments];
  }

  async cancel(command: CancelOrderCommand): Promise<Order> {
    const orderId = command.orderId.trim();
    if (!orderId) {
      throw new HttpError(400, "orderId is required");
    }

    // Whoever is at the counter asks; an administrator approves by typing their own login, which
    // the browser turns into a fresh token without touching the counter's session.
    const authorizer = command.authorizer;
    if (!authorizer) {
      throw new HttpError(403, "Login do administrador não confirmado. Digite o e-mail e a senha de um administrador.");
    }
    if (authorizer.role !== "ADMIN") {
      throw new HttpError(403, "Só um administrador pode autorizar o cancelamento de uma venda.");
    }

    const authTime = Number(authorizer.authTime || 0);
    const nowInSeconds = Math.floor(Date.now() / 1000);
    const isRecentAuth = authTime > 0 && nowInSeconds - authTime <= RECENT_AUTH_WINDOW_SECONDS;
    if (!isRecentAuth) {
      throw new HttpError(403, "A autorização do administrador expirou. Digite o e-mail e a senha de novo.");
    }

    return this.repository.cancelOrder({
      orderId,
      reason: (command.reason || "").trim(),
      actorId: command.actorId,
      actorRole: command.actorRole,
      authorizedBy: {
        id: authorizer.id,
        name: authorizer.name,
        role: authorizer.role,
        authorizationId: authorizer.authorizationId,
      },
    });
  }

  async update(command: UpdateOrderCommand): Promise<Order> {
    const orderId = command.orderId.trim();
    if (!orderId) {
      throw new HttpError(400, "orderId is required");
    }

    return this.repository.updateOrder({
      orderId,
      discount: command.discount,
      payments: command.payments,
      customerPhone: command.customerPhone,
      actorId: command.actorId,
      actorRole: command.actorRole,
    });
  }
}
