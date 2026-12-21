import { z } from "zod";

/** How many addresses the closing report may go to. */
export const MAX_CLOSING_REPORT_EMAILS = 10;

const emailSchema = z.email("E-mail inválido");

/**
 * The addresses an administrator set to get a copy of every register closing report, cleaned:
 * trimmed, lower-cased, without repeats. Refused whole when any one is not an e-mail address.
 */
export function parseClosingReportEmails(value: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: "Envie a lista de e-mails" };

  const emails: string[] = [];
  for (const raw of value) {
    const email = String(raw ?? "").trim().toLowerCase();
    if (!email) continue;
    if (!emailSchema.safeParse(email).success) return { ok: false, error: `E-mail inválido: ${email}` };
    if (!emails.includes(email)) emails.push(email);
  }

  if (emails.length > MAX_CLOSING_REPORT_EMAILS) {
    return { ok: false, error: `Até ${MAX_CLOSING_REPORT_EMAILS} e-mails para o fechamento de caixa` };
  }
  return { ok: true, value: emails };
}
