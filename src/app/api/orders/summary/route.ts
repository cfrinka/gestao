import { NextRequest, NextResponse } from "next/server";
import { withAuthorizedRoute } from "@/lib/api/authorized-route";
import { getOrdersSummary } from "@/domains/orders/orders-db";
import { seesSalesHistory } from "@/domains/orders/sales-visibility";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withAuthorizedRoute(
    request,
    // Início: the last 30 days for an administrator, the day alone for a cashier.
    async ({ user }) => NextResponse.json(await getOrdersSummary(8, seesSalesHistory(user.role) ? 30 : 1)),
    { operationName: "Orders summary GET", cache: { scope: "role" } }
  );
}
