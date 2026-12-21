import type { FiadoPaymentListEntry } from "@/domains/orders/orders-db";
import type { CancellationApproval } from "@/domains/orders/types";
import type { Order } from "@/lib/db-types";

export interface OrdersRepository {
  getOrders(startDate?: Date, endDate?: Date): Promise<Order[]>;
  getFiadoPayments(startDate?: Date, endDate?: Date): Promise<FiadoPaymentListEntry[]>;
  cancelOrder(input: {
    orderId: string;
    actorId: string;
    actorRole: string;
    reason?: string;
    authorizedBy: CancellationApproval;
  }): Promise<Order>;
  updateOrder(input: {
    orderId: string;
    discount: number;
    payments: Array<{ method: "DINHEIRO" | "DEBITO" | "CREDITO" | "PIX"; amount: number }>;
    customerPhone?: string;
    actorId: string;
    actorRole: string;
  }): Promise<Order>;
}
