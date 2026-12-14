/**
 * Sending mailboxes (Settings → Mailboxes).
 *
 * Outreach is spread across the ACTIVE mailboxes, each with its own daily cap
 * (e.g. 5–10 a day for a new, un-warmed mailbox). Rules:
 *   - a contact you've already emailed always gets mail from the SAME mailbox
 *     (follow-ups are replies in that thread, and replies come back there);
 *   - a new contact goes to the active mailbox with the fewest sends today
 *     that is still under its cap;
 *   - if a contact's mailbox is paused, removed or at its cap, their email
 *     waits rather than switching sender mid-conversation.
 *
 * `MailerPool` holds the mailers; `chooseMailbox` is the pure decision so it
 * can be unit-tested without SMTP or a database.
 */
import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { SmtpMailer, type Mailer } from "./mailer";
import { encrypt, tryDecrypt } from "../crypto";
import { dayRange } from "../time";
import { APP_TIMEZONE } from "../reminders";
import { normalizeEmail } from "../email";

type Db = PrismaClient;

/** Default per-mailbox cap for a new mailbox. */
export const DEFAULT_MAILBOX_DAILY_LIMIT = 10;
export const MAX_MAILBOX_DAILY_LIMIT = 200;

export interface PoolEntry {
  /** Lower-cased sending address. */
  address: string;
  dailyLimit: number;
  mailer: Mailer;
}

/** A set of sending mailboxes, in the order they were added. */
export class MailerPool {
  readonly entries: PoolEntry[];

  constructor(entries: PoolEntry[]) {
    this.entries = entries.map((e) => ({ ...e, address: e.address.toLowerCase() }));
  }

  get size(): number {
    return this.entries.length;
  }

  get(address: string | null | undefined): PoolEntry | null {
    if (!address) return null;
    const a = address.toLowerCase();
    return this.entries.find((e) => e.address === a) ?? null;
  }

  addresses(): string[] {
    return this.entries.map((e) => e.address);
  }
}

export type MailboxChoice =
  | { ok: true; entry: PoolEntry; sentToday: number }
  | { ok: false; code: "mailbox_limit" | "mailbox_unavailable" | "daily_limit"; reason: string };

/**
 * Pick the mailbox for one email.
 * @param sticky  the address this contact was last emailed from (or null)
 * @param mustUseSticky  true for a reply in an existing thread
 * @param sentToday  sends today per address (lower-cased)
 */
export function chooseMailbox(
  pool: MailerPool,
  sticky: string | null,
  mustUseSticky: boolean,
  sentToday: Map<string, number>
): MailboxChoice {
  const count = (a: string) => sentToday.get(a.toLowerCase()) ?? 0;
  const stickyEntry = pool.get(sticky);
  if (stickyEntry) {
    const n = count(stickyEntry.address);
    if (n >= stickyEntry.dailyLimit) {
      return {
        ok: false,
        code: "mailbox_limit",
        reason: `${stickyEntry.address} has reached its daily limit (${n}/${stickyEntry.dailyLimit}) — this goes out tomorrow from the same mailbox.`,
      };
    }
    return { ok: true, entry: stickyEntry, sentToday: n };
  }
  if (sticky && mustUseSticky) {
    return {
      ok: false,
      code: "mailbox_unavailable",
      reason: `This is a reply in a thread sent from ${sticky}, which is paused or no longer in Settings → Mailboxes. Turn it back on to send.`,
    };
  }
  let best: PoolEntry | null = null;
  for (const e of pool.entries) {
    if (count(e.address) >= e.dailyLimit) continue;
    if (!best || count(e.address) < count(best.address)) best = e;
  }
  if (!best) {
    return {
      ok: false,
      code: "daily_limit",
      reason: "Every mailbox has reached its daily limit. Sends resume tomorrow.",
    };
  }
  return { ok: true, entry: best, sentToday: count(best.address) };
}

/** Outbound emails sent today from each of `addresses` (lower-cased keys). */
export async function countSentTodayByMailbox(
  db: Db,
  addresses: string[],
  now: Date = new Date(),
  timeZone: string = APP_TIMEZONE
): Promise<Map<string, number>> {
  const { start, end } = dayRange(now, timeZone);
  const out = new Map<string, number>();
  for (const address of addresses) {
    const a = address.toLowerCase();
    const n = await db.emailMessage.count({
      where: { direction: "outbound", fromAddress: a, sentAt: { gte: start, lt: end } },
    });
    out.set(a, n);
  }
  return out;
}

/** The address this contact was most recently emailed from, or null. */
export async function lastSenderFor(db: Db, contactId: string): Promise<string | null> {
  const last = await db.emailMessage.findMany({
    where: { contactId, direction: "outbound", sentAt: { not: null }, fromAddress: { not: null } },
    orderBy: { sentAt: "desc" },
    take: 1,
  });
  return (last[0]?.fromAddress as string | null | undefined)?.toLowerCase() ?? null;
}

// ---------------------------------------------------------------------------
// Database-backed mailboxes
// ---------------------------------------------------------------------------

export interface MailboxRow {
  id: string;
  email: string;
  fromName: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  username: string | null;
  passwordEncrypted: string;
  dailyLimit: number;
  active: boolean;
  imapState: string | null;
  lastSyncedAt: Date | null;
  lastSyncError: string | null;
  createdAt: Date;
}

/** What the browser may see about a mailbox — never the password. */
export interface MailboxView {
  id: string;
  email: string;
  fromName: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  username: string | null;
  dailyLimit: number;
  active: boolean;
  hasPassword: boolean;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
}

export function toMailboxView(row: MailboxRow): MailboxView {
  return {
    id: row.id,
    email: row.email,
    fromName: row.fromName,
    smtpHost: row.smtpHost,
    smtpPort: row.smtpPort,
    smtpSecure: row.smtpSecure,
    imapHost: row.imapHost,
    imapPort: row.imapPort,
    imapSecure: row.imapSecure,
    username: row.username,
    dailyLimit: row.dailyLimit,
    active: row.active,
    hasPassword: !!row.passwordEncrypted,
    lastSyncedAt: row.lastSyncedAt ? new Date(row.lastSyncedAt).toISOString() : null,
    lastSyncError: row.lastSyncError,
  };
}

/** Login credentials for SMTP/IMAP, decrypted. Null if the password can't be read. */
export function mailboxCredentials(row: MailboxRow): { user: string; pass: string } | null {
  const pass = tryDecrypt(row.passwordEncrypted);
  if (!pass) return null;
  return { user: row.username?.trim() || row.email, pass };
}

export function mailerForMailbox(row: MailboxRow): Mailer | null {
  const creds = mailboxCredentials(row);
  if (!creds) return null;
  return new SmtpMailer({
    host: row.smtpHost,
    port: row.smtpPort,
    secure: row.smtpSecure,
    user: creds.user,
    pass: creds.pass,
    fromAddress: row.email,
    fromName: row.fromName,
  });
}

export async function listMailboxes(db: Db): Promise<MailboxRow[]> {
  return (await db.mailbox.findMany({ orderBy: { createdAt: "asc" } })) as MailboxRow[];
}

/** A pool of the ACTIVE mailboxes, or null when none are set up. */
export async function loadMailerPool(db: Db): Promise<MailerPool | null> {
  const rows = (await listMailboxes(db)).filter((r) => r.active);
  const entries: PoolEntry[] = [];
  for (const r of rows) {
    const mailer = mailerForMailbox(r);
    if (mailer) entries.push({ address: r.email, dailyLimit: r.dailyLimit, mailer });
  }
  return entries.length ? new MailerPool(entries) : null;
}

/** Every address that belongs to us (active or paused), lower-cased. */
export async function mailboxAddresses(db: Db): Promise<string[]> {
  return (await listMailboxes(db)).map((r) => r.email.toLowerCase());
}

const port = z.coerce.number().int().min(1).max(65535);

export const mailboxInputSchema = z.object({
  email: z.string().trim().email(),
  fromName: z.string().trim().min(1).max(120),
  smtpHost: z.string().trim().min(1).max(255),
  smtpPort: port.default(465),
  smtpSecure: z.boolean().default(true),
  imapHost: z.string().trim().min(1).max(255),
  imapPort: port.default(993),
  imapSecure: z.boolean().default(true),
  username: z.string().trim().max(255).optional().nullable(),
  /** Empty/absent on edit = keep the saved password. */
  password: z.string().max(500).optional(),
  dailyLimit: z.coerce.number().int().min(0).max(MAX_MAILBOX_DAILY_LIMIT).default(DEFAULT_MAILBOX_DAILY_LIMIT),
  active: z.boolean().default(true),
});
export type MailboxInput = z.infer<typeof mailboxInputSchema>;

/** Create (no id) or update (id) a mailbox. Throws on a missing new password. */
export async function saveMailbox(db: Db, input: MailboxInput, id?: string): Promise<MailboxRow> {
  const email = normalizeEmail(input.email) ?? input.email.toLowerCase();
  const password = input.password?.trim() ? input.password : null;
  const data = {
    email,
    fromName: input.fromName,
    smtpHost: input.smtpHost,
    smtpPort: input.smtpPort,
    smtpSecure: input.smtpSecure,
    imapHost: input.imapHost,
    imapPort: input.imapPort,
    imapSecure: input.imapSecure,
    username: input.username?.trim() || null,
    dailyLimit: input.dailyLimit,
    active: input.active,
  };
  if (id) {
    return (await db.mailbox.update({
      where: { id },
      data: { ...data, ...(password ? { passwordEncrypted: encrypt(password) } : {}) },
    })) as MailboxRow;
  }
  if (!password) throw new Error("A password is required for a new mailbox.");
  return (await db.mailbox.create({ data: { ...data, passwordEncrypted: encrypt(password) } })) as MailboxRow;
}

/** Can the app send at all? (an active mailbox, or the env Gmail account) */
export async function isSendingConfigured(db: Db, envConfigured: boolean): Promise<boolean> {
  if (envConfigured) return true;
  try {
    return (await db.mailbox.count({ where: { active: true } })) > 0;
  } catch {
    return false;
  }
}
