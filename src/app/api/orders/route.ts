import { NextRequest, NextResponse } from "next/server";
import { withAuthorizedRoute } from "@/lib/api/authorized-route";
import { verifyActionAuthorizer } from "@/lib/auth-api";
import { OrdersService } from "@/domains/orders/orders-service";
import { FirestoreOrdersRepository } from "@/domains/orders/firestore-orders-repository";
import { parseDateParam } from "@/lib/dates";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withAuthorizedRoute(
    request,
    async ({ request: authorizedRequest, user }) => {
      const { searchParams } = new URL(authorizedRequest.url);
      const startDate = parseDateParam(searchParams.get("startDate"), "start");
      const endDate = parseDateParam(searchParams.get("endDate"), "end");

      const service = new OrdersService(new FirestoreOrdersRepository());
      // A cashier gets only the day's sales, whatever range the request names.
      const orders = await service.list({ startDate, endDate, viewerRole: user.role });
      return NextResponse.json(orders);
    },
    // Cached per role: the same address answers a cashier with today alone.
    { operationName: "Orders GET", cache: { scope: "role" } }
  );
}

interface UpdateOrderBody {
  orderId?: string;
  discount?: number;
  payments?: Array<{ method: "DINHEIRO" | "DEBITO" | "CREDITO" | "PIX"; amount: number }>;
  customerPhone?: string;
}

interface CancelOrderBody {
  orderId?: string;
  reason?: string;
  /** ID token from the approving administrator's side sign-in (src/lib/admin-authorization.ts). */
  authorizerToken?: string;
}

export async function POST(request: NextRequest) {
  return withAuthorizedRoute(
    request,
    async ({ request: authorizedRequest, user }) => {
      const body = (await authorizedRequest.json()) as CancelOrderBody;
      const authorizer =
        typeof body.authorizerToken === "string" ? await verifyActionAuthorizer(body.authorizerToken) : null;

      const service = new OrdersService(new FirestoreOrdersRepository());
      const cancelledOrder = await service.cancel({
        orderId: String(body.orderId || "").trim(),
        reason: body.reason,
        actorId: user.uid,
        actorRole: user.role,
        authorizer: authorizer && {
          id: authorizer.uid,
          name: authorizer.name,
          role: authorizer.role,
          authTime: authorizer.authTime,
          authorizationId: authorizer.authorizationId,
        },
      });

      return NextResponse.json(cancelledOrder);
    },
    // A cashier may ask for it at their own register; the service requires an admin's fresh login.
    { roles: ["ADMIN", "CASHIER"], operationName: "Orders POST Cancel" }
  );
}

export async function PATCH(request: NextRequest) {
  return withAuthorizedRoute(
    request,
    async ({ request: authorizedRequest, user }) => {
      const body = (await authorizedRequest.json()) as UpdateOrderBody;

      const service = new OrdersService(new FirestoreOrdersRepository());
      const updatedOrder = await service.update({
        orderId: String(body.orderId || "").trim(),
        discount: Number(body.discount || 0),
        payments: Array.isArray(body.payments) ? body.payments : [],
        customerPhone: body.customerPhone,
        actorId: user.uid,
        actorRole: user.role,
      });

      return NextResponse.json(updatedOrder);
    },
    { roles: ["ADMIN"], operationName: "Orders PATCH" }
  );
}
