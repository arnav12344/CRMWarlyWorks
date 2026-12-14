import { NextResponse } from "next/server";
import { z } from "zod";
import { ImapFlow } from "imapflow";
import { formatInTimeZone } from "date-fns-tz";
import { prisma } from "@/lib/db";
import { mailboxCredentials, mailerForMailbox, type MailboxRow } from "@/lib/mail/mailboxes";
import { buildEmailContent } from "@/lib/mail/compose";
import { getSignature } from "@/lib/mail/signatureStore";
import { APP_TIMEZONE } from "@/lib/reminders";

export const runtime = "nodejs";

const schema = z.object({ id: z.string().min(1) });

/**
 * POST /api/mailboxes/test — checks the IMAP login (reading replies), then
 * sends a test email from the mailbox to itself (sending). Each step reports
 * its own error so a wrong host, port or password is easy to spot.
 */
export async function POST(request: Request) {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Missing mailbox id." }, { status: 400 });

  const row = (await prisma.mailbox.findUnique({ where: { id: parsed.data.id } })) as MailboxRow | null;
  if (!row) return NextResponse.json({ ok: false, error: "Mailbox not found." }, { status: 404 });
  const creds = mailboxCredentials(row);
  const mailer = mailerForMailbox(row);
  if (!creds || !mailer) {
    return NextResponse.json({ ok: false, error: "The saved password can't be read — enter it again." }, { status: 422 });
  }

  // 1) IMAP login
  const client = new ImapFlow({
    host: row.imapHost,
    port: row.imapPort,
    secure: row.imapSecure,
    auth: { user: creds.user, pass: creds.pass },
    logger: false,
    connectionTimeout: 7000,
    greetingTimeout: 7000,
    socketTimeout: 10000,
  });
  try {
    await client.connect();
    await client.logout();
  } catch (err) {
    try {
      client.close();
    } catch {
      /* ignore */
    }
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { ok: false, step: "imap", error: `Reading mail (IMAP ${row.imapHost}:${row.imapPort}) failed: ${message}` },
      { status: 502 }
    );
  }

  // 2) SMTP send to itself
  try {
    const stamp = formatInTimeZone(new Date(), APP_TIMEZONE, "d MMM yyyy, HH:mm");
    const signature = await getSignature();
    const content = buildEmailContent({
      body:
        `This is a test from your WarlyWorks CRM, sent from ${row.email}.\n\n` +
        `If you can read this, sending and reply-reading both work for this mailbox.` +
        `${signature ? " Your signature is below." : ""}`,
      signature,
    });
    const { messageId } = await mailer.send({
      to: row.email,
      subject: `WarlyWorks test email (${stamp})`,
      text: content.text,
      html: content.html,
    });
    return NextResponse.json({ ok: true, to: row.email, messageId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { ok: false, step: "smtp", error: `Sending (SMTP ${row.smtpHost}:${row.smtpPort}) failed: ${message}` },
      { status: 502 }
    );
  }
}
