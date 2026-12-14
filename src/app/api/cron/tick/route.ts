import { prisma } from "@/lib/db";
import { createTickHandler } from "@/lib/cron";
import { advanceEnrollments } from "@/lib/sequences";
import { syncInbox } from "@/lib/mail/inbox";
import { releaseScheduled } from "@/lib/outreach";
import { getMailer } from "@/lib/mail/mailer";
import { getAutoSendSequences, getDailySendLimit, getPlainSetting, SETTING_KEYS } from "@/lib/verify/settings";
import { inSendWindow, inSendingHours } from "@/lib/schedule";
import { loadMailerPool } from "@/lib/mail/mailboxes";
import { APP_TIMEZONE } from "@/lib/reminders";
import { getSignature } from "@/lib/mail/signatureStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/cron/tick — called every 10 minutes by the Netlify scheduled
 * function (netlify/functions/tick.mts). Requires CRON_SECRET.
 * Steps: draft due sequence steps → release scheduled sends → sync inbox.
 */
export const POST = createTickHandler({
  secret: process.env.CRON_SECRET,
  advance: () => advanceEnrollments(prisma),
  release: async (): Promise<Record<string, unknown>> => {
    const now = new Date();
    const [dailyLimit, timeZone, signature, pool, autoSend] = await Promise.all([
      getDailySendLimit(),
      getPlainSetting(SETTING_KEYS.timezone, APP_TIMEZONE),
      getSignature(),
      loadMailerPool(prisma),
      getAutoSendSequences(),
    ]);
    const autoSequence = autoSend && inSendingHours(now, timeZone);
    const r = await releaseScheduled(prisma, {
      mailer: getMailer(),
      pool,
      now,
      timeZone,
      dailyLimit,
      signature,
      // During the weekly window, also flush emails parked for "next window".
      includeWindow: inSendWindow(now),
      autoSequence,
      // At most one email per mailbox per tick (every 10 min), so sends are
      // spread through the day instead of going out in a burst.
      ...(pool ? { max: pool.size } : {}),
    });
    return { ...r, autoSequence, mailboxes: pool?.size ?? 0 } as unknown as Record<string, unknown>;
  },
  sync: (deadlineMs) => syncInbox(prisma, { deadlineMs }) as unknown as Promise<Record<string, unknown>>,
  // Netlify sync functions stop at 10s; connect + login take ~2-3s, so keep
  // the fetch loop short. Unprocessed mail is picked up on the next tick.
  syncBudgetMs: 4500,
});
