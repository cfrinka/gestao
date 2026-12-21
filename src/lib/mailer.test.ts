import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MailerNotConfiguredError, ResendApiError, describeMailError, mailerConfigured, sendMail } from "./mailer";

const MAIL_ENV = ["RESEND_API_KEY", "MAIL_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS"];

const message = {
  to: ["dona@loja.com", "contador@loja.com"],
  subject: "Fechamento de caixa",
  text: "Resumo",
  attachments: [{ filename: "fechamento-caixa-2026-12-21.pdf", content: Buffer.from("%PDF-1.3 teste"), contentType: "application/pdf" }],
};

function resendReplies(status: number, body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  for (const name of MAIL_ENV) vi.stubEnv(name, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("which way mail goes", () => {
  it("is off with nothing set", async () => {
    expect(mailerConfigured()).toBe(false);
    await expect(sendMail(message)).rejects.toBeInstanceOf(MailerNotConfiguredError);
  });

  it("is on with only a Resend key, or with the three SMTP settings", () => {
    vi.stubEnv("RESEND_API_KEY", "re_teste");
    expect(mailerConfigured()).toBe(true);

    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("SMTP_HOST", "smtp.gmail.com");
    vi.stubEnv("SMTP_USER", "loja@gmail.com");
    expect(mailerConfigured()).toBe(false);
    vi.stubEnv("SMTP_PASS", "senha-de-app");
    expect(mailerConfigured()).toBe(true);
  });
});

describe("sending through Resend", () => {
  beforeEach(() => {
    vi.stubEnv("RESEND_API_KEY", "re_teste");
  });

  it("posts the message with the PDF in Base64, from MAIL_FROM", async () => {
    vi.stubEnv("MAIL_FROM", "Loja <caixa@loja.com.br>");
    // Resend wins when SMTP is set too.
    vi.stubEnv("SMTP_HOST", "smtp.gmail.com");
    vi.stubEnv("SMTP_USER", "loja@gmail.com");
    vi.stubEnv("SMTP_PASS", "senha-de-app");
    const fetchMock = resendReplies(200, { id: "49a3999c" });

    await sendMail(message);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ Authorization: "Bearer re_teste", "Content-Type": "application/json" });
    expect(JSON.parse(init.body)).toEqual({
      from: "Loja <caixa@loja.com.br>",
      to: ["dona@loja.com", "contador@loja.com"],
      subject: "Fechamento de caixa",
      text: "Resumo",
      attachments: [{ filename: "fechamento-caixa-2026-12-21.pdf", content: Buffer.from("%PDF-1.3 teste").toString("base64") }],
    });
  });

  it("sends from Resend's test address when MAIL_FROM is not set", async () => {
    const fetchMock = resendReplies(200, { id: "49a3999c" });
    await sendMail(message);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).from).toBe("onboarding@resend.dev");
  });

  it("turns a refusal into an error the store can read", async () => {
    const cases: Array<[number, unknown, string]> = [
      [401, { statusCode: 401, name: "validation_error", message: "API key is invalid" }, "chave de API"],
      [
        403,
        { statusCode: 403, name: "validation_error", message: "You can only send testing emails to your own email address (dona@loja.com)." },
        "domínio é verificado",
      ],
      [403, { statusCode: 403, name: "validation_error", message: "The loja.com.br domain is not verified." }, "não está verificado"],
      [429, { statusCode: 429, name: "daily_quota_exceeded", message: "You have reached your daily email sending quota." }, "limite de envios"],
      [429, { statusCode: 429, name: "rate_limit_exceeded", message: "Too many requests." }, "Tente de novo"],
      [500, "not json", "fora do ar"],
    ];
    for (const [status, body, words] of cases) {
      resendReplies(status, body);
      const error = await sendMail(message).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ResendApiError);
      expect(describeMailError(error)).toContain(words);
    }
  });

  it("reads no connection as no connection", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const error = await sendMail(message).catch((caught: unknown) => caught);
    expect(describeMailError(error)).toBe("Sem conexão com o servidor de e-mail.");
    expect(describeMailError(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe(
      "Sem conexão com o servidor de e-mail."
    );
  });
});
