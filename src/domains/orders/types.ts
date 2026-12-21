export interface ListOrdersQuery {
  startDate?: Date;
  endDate?: Date;
  /** Who is asking: a cashier gets only the day's sales, whatever range was asked for. */
  viewerRole: string;
  /** The current time (tests); defaults to now. */
  now?: Date;
}

/** The administrator who approved a cancellation by typing their own login on the spot. */
export interface CancellationAuthorizer {
  id: string;
  name: string;
  role: string;
  /** When they typed it (the token's auth_time, in seconds). */
  authTime?: number;
  /** Lets the sign-in be used for one cancellation only. */
  authorizationId: string;
}

/** What the cancellation records about its approval. */
export type CancellationApproval = Omit<CancellationAuthorizer, "authTime">;

export interface CancelOrderCommand {
  orderId: string;
  reason?: string;
  /** Whoever is signed in at the counter (a cashier or an admin). */
  actorId: string;
  actorRole: string;
  /** Null when no valid admin sign-in came with the request. */
  authorizer: CancellationAuthorizer | null;
}

export interface UpdateOrderCommand {
  orderId: string;
  discount: number;
  payments: Array<{ method: "DINHEIRO" | "DEBITO" | "CREDITO" | "PIX"; amount: number }>;
  customerPhone?: string;
  actorId: string;
  actorRole: string;
}
