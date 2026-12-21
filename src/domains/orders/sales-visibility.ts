import { endOfStoreDay, startOfStoreDay, toStoreISODate } from "@/lib/dates";

/**
 * Who may look back at past sales: an administrator, and the read-only auditor. A cashier sees
 * only the day's sales (the store's day, in Brasília time), on Vendas and on Início. Any other
 * or missing role gets the cashier's view.
 */
export function seesSalesHistory(role: string | undefined): boolean {
  return role === "ADMIN" || role === "AUDITOR";
}

/**
 * The range a listing of sales may cover for this role: the one asked for, or today alone for a
 * cashier, whatever was asked (the server holds to it; the screens only stop offering it).
 */
export function visibleSalesRange(
  role: string | undefined,
  requested: { startDate?: Date; endDate?: Date },
  now: Date = new Date()
): { startDate?: Date; endDate?: Date } {
  if (seesSalesHistory(role)) return { startDate: requested.startDate, endDate: requested.endDate };
  const today = toStoreISODate(now);
  return { startDate: startOfStoreDay(today)!, endDate: endOfStoreDay(today)! };
}
