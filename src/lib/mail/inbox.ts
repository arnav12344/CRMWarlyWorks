/**
 * Inbox sync over IMAP for every sending mailbox (Settings → Mailboxes) and the
 * original env-configured Gmail account (imap.gmail.com:993, App Password).
 *
 * Reads INBOX messages newer than the last UID we processed (stored in the
 * `imap_state` Setting), parses them, and hands them to `processInbound`.
 * The first run looks back 7 days. Designed to stay inside a serverless time
 * budget: it stops fetching once `deadlineMs` is reached and resumes from the
 * saved UID next time.
 *
 * Cloudflare Email Routing forwards replies sent to a@warlyworks.com into this
 * Gmail inbox; Gmail's own bounce notices (mailer-daemon) land here too.
 */
import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import type { PrismaClient } from "@prisma/client";
import { readMailConfig, ownAddresses } from "./config";
import { listMailboxes, mailboxCredentials } from "./mailboxes";
import { processInbound, type InboundMail, type ProcessSummary } from "./inbound";
import { getPlainSetting, saveSetting, SETTING_KEYS } from "../verify/settings";

const MAX_FULL_SIZE = 1_000_000; // bytes; bigger messages are read headers-only
const MAX_PER_RUN = 40;
const FIRST_RUN_LOOKBACK_DAYS = 7;

interface ImapState {
  uidValidity: string;
  lastUid: number;
}

export interface SyncResult extends ProcessSummary {
  ok: boolean;
  configured: boolean;
  fetched: number;
  more: boolean;
  error?: string;
}

function emptySummary(): ProcessSummary {
  return { replies: 0, bounces: 0, optouts: 0, autoreplies: 0, ignored: 0, duplicates: 0 };
}

function headerMap(parsed: ParsedMail): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of parsed.headers) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
    else if (value && typeof value === "object" && "value" in value) {
      out[key.toLowerCase()] = String((value as { value: unknown }).value);
    } else if (value != null) out[key.toLowerCase()] = String(value);
  }
  return out;
}

/** Convert a mailparser result into our transport-agnostic InboundMail. */
export function toInboundMail(parsed: ParsedMail, fallbackDate: Date): InboundMail {
  const refs = parsed.references;
  const fromAddr = parsed.from?.value?.[0]?.address ?? null;
  const headers = headerMap(parsed);
  const ctHeader = parsed.headers.get("content-type");
  const contentType =
    ctHeader && typeof ctHeader === "object" && "value" in ctHeader
      ? `${(ctHeader as { value: string }).value}; ${JSON.stringify((ctHeader as { params?: unknown }).params ?? {})}`
      : headers["content-type"] ?? null;
  return {
    messageId: parsed.messageId ?? null,
    inReplyTo: parsed.inReplyTo ?? null,
    references: Array.isArray(refs) ? refs : refs ? [refs] : [],
    from: fromAddr,
    subject: parsed.subject ?? "",
    text: parsed.text ?? (typeof parsed.html === "string" ? parsed.html.replace(/<[^>]+>/g, " ") : ""),
    headers,
    contentType,
    date: parsed.date ?? fallbackDate,
  };
}

async function loadState(): Promise<ImapState | null> {
  const raw = await getPlainSetting(SETTING_KEYS.imapState, "");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ImapState;
  } catch {
    return null;
  }
}

/** When did the last successful sync finish? (ISO string or null) */
export async function lastSyncedAt(): Promise<string | null> {
  const v = await getPlainSetting(SETTING_KEYS.imapLastSync, "");
  return v || null;
}

/** IMAP login for one inbox. */
export interface ImapConnection {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

interface InboxFetch {
  mails: InboundMail[];
  uidValidity: string;
  lastUid: number;
  more: boolean;
  error?: string;
}

/** Fetch new INBOX messages from one account, resuming after `state`. */
async function fetchNewMail(
  conn: ImapConnection,
  state: ImapState | null,
  deadline: number,
  now: Date
): Promise<InboxFetch> {
  const client = new ImapFlow({
    host: conn.host,
    port: conn.port,
    secure: conn.secure,
    auth: { user: conn.user, pass: conn.pass },
    logger: false,
    connectionTimeout: 7000,
    greetingTimeout: 7000,
    socketTimeout: 15000,
  });

  const mails: InboundMail[] = [];
  let maxUid = 0;
  let more = false;
  let uidValidity = "";

  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const box = client.mailbox;
      uidValidity = box ? String(box.uidValidity) : "";

      let uids: number[] = [];
      if (!state || state.uidValidity !== uidValidity) {
        const since = new Date(now.getTime() - FIRST_RUN_LOOKBACK_DAYS * 24 * 3600 * 1000);
        uids = (await client.search({ since }, { uid: true })) || [];
      } else {
        const found = (await client.search({ uid: `${state.lastUid + 1}:*` }, { uid: true })) || [];
        uids = found.filter((u) => u > state!.lastUid);
      }
      uids.sort((a, b) => a - b);
      if (uids.length > MAX_PER_RUN) {
        more = true;
        uids = uids.slice(0, MAX_PER_RUN);
      }

      if (uids.length) {
        // Pass 1: sizes, so huge messages are read headers-only.
        const sizes = new Map<number, number>();
        for await (const msg of client.fetch(uids.join(","), { uid: true, size: true }, { uid: true })) {
          sizes.set(msg.uid, msg.size ?? 0);
        }
        // Pass 2: one message at a time in UID order, so stopping at the
        // deadline never skips anything — we resume after the last handled UID.
        for (const uid of uids) {
          if (Date.now() > deadline) {
            more = true;
            break;
          }
          const big = (sizes.get(uid) ?? 0) > MAX_FULL_SIZE;
          const msg = await client.fetchOne(
            String(uid),
            big ? { uid: true, headers: true } : { uid: true, source: true },
            { uid: true }
          );
          if (msg) {
            const raw = big ? msg.headers : msg.source;
            if (raw) {
              const inbound = toInboundMail(await simpleParser(raw), now);
              if (big) inbound.text = "(Large message — open it in your mail app to read the full text.)";
              mails.push(inbound);
            }
          }
          maxUid = uid;
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (err) {
    try {
      client.close();
    } catch {
      /* ignore */
    }
    const lastUid = Math.max(state?.uidValidity === uidValidity ? state.lastUid : 0, maxUid);
    return { mails, uidValidity, lastUid, more: true, error: err instanceof Error ? err.message : String(err) };
  }

  const lastUid = Math.max(state?.uidValidity === uidValidity ? state.lastUid : 0, maxUid);
  return { mails, uidValidity, lastUid, more };
}

function parseState(raw: string | null | undefined): ImapState | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ImapState;
  } catch {
    return null;
  }
}

function addSummary(into: ProcessSummary, add: ProcessSummary): void {
  for (const k of Object.keys(into) as (keyof ProcessSummary)[]) into[k] += add[k];
}

/**
 * Read replies, bounces and opt-outs from every mailbox in Settings →
 * Mailboxes (least recently synced first, until the time budget runs out),
 * plus the original env-configured Gmail account if it is still set.
 */
export async function syncInbox(
  db: PrismaClient,
  opts: { deadlineMs?: number; now?: Date } = {}
): Promise<SyncResult & { mailboxes?: Array<{ email: string; fetched: number; error?: string }> }> {
  const cfg = readMailConfig();
  const rows = (await listMailboxes(db))
    .filter((r) => mailboxCredentials(r))
    .sort((a, b) => (a.lastSyncedAt ? new Date(a.lastSyncedAt).getTime() : 0) - (b.lastSyncedAt ? new Date(b.lastSyncedAt).getTime() : 0));

  if (!cfg && rows.length === 0) {
    return { ok: false, configured: false, fetched: 0, more: false, ...emptySummary(), error: "No mailbox connected." };
  }

  const started = Date.now();
  const deadline = started + (opts.deadlineMs ?? 4500);
  const now = opts.now ?? new Date();
  const own = Array.from(new Set([...ownAddresses(cfg), ...rows.map((r) => r.email.toLowerCase())]));

  const summary = emptySummary();
  let fetched = 0;
  let more = false;
  const errors: string[] = [];
  const perMailbox: Array<{ email: string; fetched: number; error?: string }> = [];

  for (const row of rows) {
    if (Date.now() > deadline) {
      more = true;
      break;
    }
    const creds = mailboxCredentials(row)!;
    const res = await fetchNewMail(
      { host: row.imapHost, port: row.imapPort, secure: row.imapSecure, user: creds.user, pass: creds.pass },
      parseState(row.imapState),
      deadline,
      now
    );
    if (res.mails.length) addSummary(summary, await processInbound(db, res.mails, { ownAddresses: own }));
    fetched += res.mails.length;
    more = more || res.more;
    if (res.error) errors.push(`${row.email}: ${res.error}`);
    await db.mailbox.update({
      where: { id: row.id },
      data: {
        ...(res.uidValidity ? { imapState: JSON.stringify({ uidValidity: res.uidValidity, lastUid: res.lastUid }) } : {}),
        lastSyncedAt: new Date(),
        lastSyncError: res.error ?? null,
      },
    });
    perMailbox.push({ email: row.email, fetched: res.mails.length, ...(res.error ? { error: res.error } : {}) });
  }

  // The original Gmail account (env vars), if still configured.
  if (cfg && Date.now() <= deadline) {
    const res = await fetchNewMail(
      { host: "imap.gmail.com", port: 993, secure: true, user: cfg.user, pass: cfg.appPassword },
      await loadState(),
      deadline,
      now
    );
    if (res.mails.length) addSummary(summary, await processInbound(db, res.mails, { ownAddresses: own }));
    fetched += res.mails.length;
    more = more || res.more;
    if (res.error) errors.push(`${cfg.user}: ${res.error}`);
    if (res.uidValidity) {
      await saveSetting(SETTING_KEYS.imapState, JSON.stringify({ uidValidity: res.uidValidity, lastUid: res.lastUid }));
    }
    perMailbox.push({ email: cfg.user, fetched: res.mails.length, ...(res.error ? { error: res.error } : {}) });
  } else if (cfg) {
    more = true;
  }

  await saveSetting(SETTING_KEYS.imapLastSync, new Date().toISOString());
  return {
    ok: errors.length === 0,
    configured: true,
    fetched,
    more,
    ...summary,
    ...(errors.length ? { error: errors.join("; ") } : {}),
    mailboxes: perMailbox,
  };
}
