import { NextRequest, NextResponse } from "next/server";
import { withAuthorizedRoute } from "@/lib/api/authorized-route";
import { HttpError } from "@/lib/api/http-errors";
import { getClosingReportEmails, setClosingReportEmails } from "@/domains/settings/settings-db";
import { parseClosingReportEmails } from "@/domains/settings/closing-report-emails";
import { mailerConfigured } from "@/lib/mailer";

export const dynamic = "force-dynamic";

/**
 * The addresses that get a copy of every register closing report. Administrators only: unlike
 * the store settings, a cashier never receives them.
 */
export async function GET(request: NextRequest) {
  return withAuthorizedRoute(
    request,
    async () => NextResponse.json({ emails: await getClosingReportEmails(), mailerConfigured: mailerConfigured() }),
    { roles: ["ADMIN"], operationName: "Closing report e-mails GET" }
  );
}

export async function PUT(request: NextRequest) {
  return withAuthorizedRoute(
    request,
    async ({ request: authorizedRequest, user }) => {
      const body = await authorizedRequest.json();
      const parsed = parseClosingReportEmails(body?.emails);
      if (!parsed.ok) throw new HttpError(400, parsed.error);
      const emails = await setClosingReportEmails(parsed.value, user.uid);
      return NextResponse.json({ emails, mailerConfigured: mailerConfigured() });
    },
    { roles: ["ADMIN"], operationName: "Closing report e-mails PUT" }
  );
}
