import { Timestamp } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import type { DiscountSettings, StoreSettings } from "@/lib/db-types";
import { convertTimestamp } from "@/domains/shared/firestore-serializers";
import { cached } from "@/lib/server-cache";

const DEFAULT_DISCOUNT_SETTINGS: DiscountSettings = {
  pixDiscountEnabled: false,
  pixDiscountPercent: 5,
  fixedDiscountEnabled: false,
  fixedDiscountPercent: 0,
  progressiveDiscountEnabled: false,
  progressiveDiscount1Item: 0,
  progressiveDiscount2Items: 0,
  progressiveDiscount3PlusItems: 40,
  progressiveDiscount4PlusItems: 60,
  productDiscountsEnabled: false,
  productDiscounts: [],
};

const DEFAULT_SETTINGS: Omit<StoreSettings, "id" | "updatedAt"> = {
  storeName: "Gestao Loja",
  address: "",
  phone: "",
  cnpj: "",
  footerMessage: "Obrigado pela preferencia!\nVolte sempre!",
  exchangeDays: 10,
  commissionPercent: 3,
  fiadoLimit: 0,
  fiadoMaxDays: 60,
  registerDifferenceLimit: 10,
  discounts: DEFAULT_DISCOUNT_SETTINGS,
  logoDataUrl: "",
};

export async function getStoreSettings(): Promise<StoreSettings> {
  const doc = await adminDb.collection("settings").doc("store").get();

  if (!doc.exists) {
    return {
      id: "store",
      ...DEFAULT_SETTINGS,
      updatedAt: new Date(),
    };
  }

  return {
    id: doc.id,
    ...DEFAULT_SETTINGS,
    ...convertTimestamp<Omit<StoreSettings, "id">>(doc.data()!),
  };
}

/** Store settings from the server cache; dropped by any write, settings saves included. */
export function getStoreSettingsCached(): Promise<StoreSettings> {
  return cached("settings:store", getStoreSettings);
}

export async function updateStoreSettings(
  settings: Partial<Omit<StoreSettings, "id" | "updatedAt">>
): Promise<StoreSettings> {
  const now = new Date();
  await adminDb
    .collection("settings")
    .doc("store")
    .set(
      {
        ...settings,
        updatedAt: Timestamp.fromDate(now),
      },
      { merge: true }
    );

  return getStoreSettings();
}

/**
 * Who gets a copy of every register closing report by e-mail. Kept apart from the store settings,
 * which every signed-in user reads (the PDV needs them): these addresses are for administrators.
 */
const closingReportRef = () => adminDb.collection("settings").doc("closingReport");

export async function getClosingReportEmails(): Promise<string[]> {
  const doc = await closingReportRef().get();
  const emails = doc.exists ? doc.data()?.emails : undefined;
  return Array.isArray(emails) ? emails.filter((email): email is string => typeof email === "string" && email.length > 0) : [];
}

export async function setClosingReportEmails(emails: string[], updatedBy: string): Promise<string[]> {
  await closingReportRef().set({ emails, updatedBy, updatedAt: Timestamp.fromDate(new Date()) });
  return emails;
}
