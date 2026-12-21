import nodemailer, { type Transporter } from "nodemailer";

/**
 * Outgoing e-mail, server only. Two ways, set on the host (Vercel, Easypanel) and in .env:
 *
 * - Resend (used whenever RESEND_API_KEY is set): MAIL_FROM must be an address on a domain
 *   verified at resend.com/domains. Without MAIL_FROM it sends from Resend's test address,
 *   which only reaches the e-mail of the Resend account itself.
 * - SMTP, e.g. Gmail with an app password: SMTP_HOST, SMTP_USER, SMTP_PASS, and optionally
 *   SMTP_PORT (587) and SMTP_SECURE ("true"; the default on port 465). MAIL_FROM defaults to
 *   SMTP_USER.
 *
 * With neither, nothing is sent and callers report that instead.
 */

const RESEND_API_URL = "https://api.resend.com/emails";
const RESEND_TEST_SENDER = "onboarding@resend.dev";
// A closing waits for the send: give up rather than hang on a server that does not answer.
const SEND_TIMEOUT_MS = 20_000;

type MailTransport =
  | { kind: "resend"; apiKey: string; from: string }
  | { kind: "smtp"; host: string; port: number; secure: boolean; user: string; pass: string; from: string };

function mailTransport(): MailTransport | null {
  const from = process.env.MAIL_FROM?.trim();
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (apiKey) return { kind: "resend", apiKey, from: from || RESEND_TEST_SENDER };

  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE.trim() === "true" : port === 465;
  return { kind: "smtp", host, port, secure, user, pass, from: from || user };
}

export function mailerConfigured(): boolean {
  return mailTransport() !== null;
}

export class MailerNotConfiguredError extends Error {
  constructor() {
    super("No mail transport is configured (RESEND_API_KEY, or SMTP_HOST, SMTP_USER and SMTP_PASS)");
    this.name = "MailerNotConfiguredError";
  }
}

/** A send the Resend API refused: its HTTP status, error name and message (resend.com/docs/api-reference/errors). */
export class ResendApiError extends Error {
  constructor(
    readonly status: number,
    readonly errorName: string,
    message: string
  ) {
    super(message || `Resend API error ${status}`);
    this.name = "ResendApiError";
  }
}

export interface MailMessage {
  to: string[];
  subject: string;
  text: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
}

export async function sendMail(message: MailMessage): Promise<void> {
  const transport = mailTransport();
  if (!transport) throw new MailerNotConfiguredError();
  if (transport.kind === "resend") return sendWithResend(transport, message);
  return sendWithSmtp(transport, message);
}

async function sendWithResend(transport: Extract<MailTransport, { kind: "resend" }>, message: MailMessage): Promise<void> {
  const response = await fetch(RESEND_API_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${transport.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: transport.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      // Base64 content; Resend takes the type from the file name.
      ...(message.attachments?.length
        ? { attachments: message.attachments.map((file) => ({ filename: file.filename, content: file.content.toString("base64") })) }
        : {}),
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (response.ok) return;

  const body = (await response.json().catch(() => null)) as { name?: unknown; message?: unknown } | null;
  throw new ResendApiError(response.status, String(body?.name ?? ""), String(body?.message ?? ""));
}

let smtpTransporter: { key: string; transport: Transporter } | null = null;

async function sendWithSmtp(transport: Extract<MailTransport, { kind: "smtp" }>, message: MailMessage): Promise<void> {
  const key = `${transport.host}:${transport.port}:${transport.secure}:${transport.user}`;
  if (smtpTransporter?.key !== key) {
    smtpTransporter = {
      key,
      transport: nodemailer.createTransport({
        host: transport.host,
        port: transport.port,
        secure: transport.secure,
        auth: { user: transport.user, pass: transport.pass },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: SEND_TIMEOUT_MS,
      }),
    };
  }

  await smtpTransporter.transport.sendMail({
    from: transport.from,
    to: message.to,
    subject: message.subject,
    text: message.text,
    attachments: message.attachments,
  });
}

/** Why a send failed, in words for the store (Portuguese); the full error goes to the server log. */
export function describeMailError(error: unknown): string {
  const offline = "Sem conexão com o servidor de e-mail.";
  if (error instanceof MailerNotConfiguredError) return "O envio de e-mail não está configurado no servidor.";

  if (error instanceof ResendApiError) {
    const text = error.message.toLowerCase();
    if (error.status === 401 || error.errorName.endsWith("_api_key")) {
      return "O Resend recusou a chave de API. Confira a RESEND_API_KEY no servidor.";
    }
    if (text.includes("testing emails")) {
      return "O Resend só envia para outros e-mails depois que um domínio é verificado; por enquanto só chega ao e-mail da conta do Resend.";
    }
    if (text.includes("not verified")) return "O domínio do remetente (MAIL_FROM) não está verificado no Resend.";
    if (error.errorName === "daily_quota_exceeded" || error.errorName === "monthly_quota_exceeded") {
      return "Acabou o limite de envios do plano do Resend.";
    }
    if (error.status === 429) return "Muitos envios seguidos. Tente de novo em instantes.";
    if (error.status >= 500) return "O Resend está fora do ar no momento.";
    return "O Resend recusou o e-mail.";
  }

  const { code, name, message } = (error ?? {}) as { code?: string; name?: string; message?: string };
  if (code === "EAUTH") return "O servidor de e-mail recusou o login. Confira o usuário e a senha do SMTP.";
  if (code === "ETIMEDOUT" || code === "ECONNECTION" || code === "ESOCKET" || code === "EDNS") return offline;
  if (code === "EENVELOPE") return "O servidor de e-mail recusou um dos endereços.";
  // fetch: no answer in time, or no connection at all.
  if (name === "TimeoutError" || name === "AbortError") return offline;
  if (error instanceof TypeError && /fetch failed/i.test(message || "")) return offline;
  return "Não foi possível enviar o e-mail.";
}
