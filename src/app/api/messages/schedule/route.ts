import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { scheduleMessages } from "@/lib/outreach";
import { parseExactTime, resolveSchedule } from "@/lib/schedule";

export const runtime = "nodejs";

/**
 * POST /api/messages/schedule — set (or clear) when queued messages send.
 * Body: { messageIds, schedule: now|today|thursday|window|at, todayTime?, at? }.
 * "now" clears the schedule so they go out on the next Send / tick.
 * "at" sends at an exact future time (ISO 8601, within 60 days), e.g. a set
 * weekday at 09:00 in the prospects' timezone.
 */
const schema = z.object({
  messageIds: z.array(z.string().min(1)).min(1).max(500),
  schedule: z.enum(["now", "today", "thursday", "window", "at"]),
  todayTime: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
  at: z.string().datetime({ offset: true }).optional(),
});


export async function POST(request: Request) {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  let scheduledFor: Date | null;
  if (parsed.data.schedule === "at") {
    const exact = parseExactTime(parsed.data.at);
    if (typeof exact === "string") return NextResponse.json({ error: exact }, { status: 400 });
    scheduledFor = exact;
  } else {
    scheduledFor = resolveSchedule(parsed.data.schedule, new Date(), parsed.data.todayTime);
  }
  const count = await scheduleMessages(prisma, parsed.data.messageIds, scheduledFor);
  return NextResponse.json({ ok: true, count, scheduledFor: scheduledFor ? scheduledFor.toISOString() : null });
}
