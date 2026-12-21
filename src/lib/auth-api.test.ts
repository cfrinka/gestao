import { beforeEach, describe, expect, it, vi } from "vitest";

// Who each fake token belongs to, and the access record (users/{uid}) on file for them.
const tokens: Record<string, { uid: string; email: string; auth_time?: number } | Error> = {};
const accessRecords: Record<string, Record<string, unknown> | undefined> = {};

const verifyIdToken = vi.fn(async (token: string, _checkRevoked?: boolean) => {
  const decoded = tokens[token];
  if (!decoded) throw Object.assign(new Error("bad token"), { code: "auth/argument-error" });
  if (decoded instanceof Error) throw decoded;
  return decoded;
});

vi.mock("./firebase-admin", () => ({
  adminAuth: { verifyIdToken: (token: string, checkRevoked?: boolean) => verifyIdToken(token, checkRevoked) },
  adminDb: {
    collection: () => ({
      doc: (uid: string) => ({
        get: async () => ({ exists: accessRecords[uid] !== undefined, data: () => accessRecords[uid] }),
      }),
    }),
  },
}));
vi.mock("./server-cache", () => ({ cached: (_key: string, load: () => Promise<unknown>) => load() }));

import { verifyActionAuthorizer } from "./auth-api";

const now = Math.floor(Date.now() / 1000);

beforeEach(() => {
  for (const key of Object.keys(tokens)) delete tokens[key];
  for (const key of Object.keys(accessRecords)) delete accessRecords[key];
  verifyIdToken.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("verifyActionAuthorizer", () => {
  it("accepts every active administrator, not only the one signed in at the counter", async () => {
    // Three admins, any of whom may walk up to a register that someone else has open.
    for (const [uid, name] of [["admin-1", "Admin Um"], ["admin-2", "Admin Dois"], ["admin-3", "Admin Três"]]) {
      tokens[`token-${uid}`] = { uid, email: `${uid}@loja.com`, auth_time: now };
      accessRecords[uid] = { name, role: "ADMIN", isActive: true };
    }

    for (const uid of ["admin-1", "admin-2", "admin-3"]) {
      await expect(verifyActionAuthorizer(`token-${uid}`)).resolves.toMatchObject({
        uid,
        role: "ADMIN",
        authTime: now,
        authorizationId: `${uid}_${now}`,
      });
    }
  });

  it("reads a legacy OWNER record as an administrator", async () => {
    tokens.t = { uid: "owner-1", email: "dona@loja.com", auth_time: now };
    accessRecords["owner-1"] = { name: "Dona", role: "OWNER" };
    await expect(verifyActionAuthorizer("t")).resolves.toMatchObject({ uid: "owner-1", role: "ADMIN" });
  });

  it("checks the approval token against revocation and a disabled login", async () => {
    tokens.t = { uid: "admin-1", email: "a@loja.com", auth_time: now };
    accessRecords["admin-1"] = { name: "Admin", role: "ADMIN" };
    await verifyActionAuthorizer("t");
    expect(verifyIdToken).toHaveBeenCalledWith("t", true);
  });

  it("returns a cashier as a cashier, for the service to refuse", async () => {
    tokens.t = { uid: "cashier-1", email: "caixa@loja.com", auth_time: now };
    accessRecords["cashier-1"] = { name: "Caixa", role: "CASHIER" };
    await expect(verifyActionAuthorizer("t")).resolves.toMatchObject({ role: "CASHIER" });
  });

  it("gives nothing for a deactivated admin, a login with no access record, or a refused token", async () => {
    tokens.inactive = { uid: "admin-off", email: "off@loja.com", auth_time: now };
    accessRecords["admin-off"] = { name: "Ex-admin", role: "ADMIN", isActive: false };
    tokens.stray = { uid: "stray", email: "stray@loja.com", auth_time: now };
    tokens.disabled = Object.assign(new Error("disabled"), { code: "auth/user-disabled" });

    await expect(verifyActionAuthorizer("inactive")).resolves.toBeNull();
    await expect(verifyActionAuthorizer("stray")).resolves.toBeNull();
    await expect(verifyActionAuthorizer("disabled")).resolves.toBeNull();
    await expect(verifyActionAuthorizer("unknown")).resolves.toBeNull();
  });

  it("gives nothing for an empty token or one without an auth time", async () => {
    tokens.t = { uid: "admin-1", email: "a@loja.com" };
    accessRecords["admin-1"] = { name: "Admin", role: "ADMIN" };
    await expect(verifyActionAuthorizer("")).resolves.toBeNull();
    await expect(verifyActionAuthorizer("t")).resolves.toBeNull();
  });
});
