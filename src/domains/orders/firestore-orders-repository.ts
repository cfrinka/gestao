import { cancelOrder, getFiadoPaymentEntries, getOrders, updateOrder, type FiadoPaymentListEntry } from "@/domains/orders/orders-db";
import type { OrdersRepository } from "@/domains/orders/repository";
import type { CancellationApproval } from "@/domains/orders/types";
import type { Order } from "@/lib/db-types";

export class FirestoreOrdersRepository implements OrdersRepository {
  async getOrders(startDate?: Date, endDate?: Date): Promise<Order[]> {
    return getOrders(startDate, endDate);
  }

  async getFiadoPayments(startDate?: Date, endDate?: Date): Promise<FiadoPaymentListEntry[]> {
    return getFiadoPaymentEntries(startDate, endDate);
  }

  async cancelOrder(input: {
    orderId: string;
    actorId: string;
    actorRole: string;
    reason?: string;
    authorizedBy: CancellationApproval;
  }): Promise<Order> {
    return cancelOrder(input);
  }

  async updateOrder(input: {
    orderId: string;
    discount: number;
    payments: Array<{ method: "DINHEIRO" | "DEBITO" | "CREDITO" | "PIX"; amount: number }>;
    customerPhone?: string;
    actorId: string;
    actorRole: string;
  }): Promise<Order> {
    return updateOrder(input);
  }
}
