import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import {
  listMailboxes,
  mailboxInputSchema,
  saveMailbox,
  toMailboxView,
  countSentTodayByMailbox,
} from "@/lib/mail/mailboxes";
import { getPlainSetting, SETTING_KEYS } from "@/lib/verify/settings";
import { APP_TIMEZONE } from "@/lib/reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/mailboxes — every mailbox with today's send count. Never returns passwords. */
export async function GET() {
  const rows = await listMailboxes(prisma);
  const timeZone = await getPlainSetting(SETTING_KEYS.timezone, APP_TIMEZONE);
  const counts = await countSentTodayByMailbox(prisma, rows.map((r) => r.email), new Date(), timeZone);
  return NextResponse.json({
    mailboxes: rows.map((r) => ({ ...toMailboxView(r), sentToday: counts.get(r.email.toLowerCase()) ?? 0 })),
  });
}

const postSchema = mailboxInputSchema.extend({ id: z.string().min(1).optional() });

/** POST /api/mailboxes — create (no id) or update (id). An empty password keeps the saved one. */
export async function POST(request: Request) {
  const parsed = postSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return NextResponse.json(
      { error: issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "Invalid mailbox." },
      { status: 400 }
    );
  }
  const { id, ...input } = parsed.data;
  try {
    const row = await saveMailbox(prisma, input, id);
    return NextResponse.json({ ok: true, mailbox: toMailboxView(row) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const duplicate = /unique constraint/i.test(message);
    return NextResponse.json(
      { error: duplicate ? "That email address is already added." : message },
      { status: duplicate ? 409 : 400 }
    );
  }
}

/** DELETE /api/mailboxes?id=… — remove a mailbox. Sent history is kept. */
export async function DELETE(request: Request) {
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Missing id." }, { status: 400 });
  await prisma.mailbox.delete({ where: { id } }).catch(() => null);
  return NextResponse.json({ ok: true });
}
