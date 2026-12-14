/**
 * Outbound mail transport.
 *
 * `Mailer` is a tiny interface so the send pipeline can be unit-tested with
 * `FakeMailer`, and so the transport can be swapped (e.g. to a domain SMTP or
 * Resend) by changing only this file.
 *
 * SmtpMailer sends through any SMTP server (used for the mailboxes added in
 * Settings → Mailboxes). GmailSmtpMailer is the original env-configured account:
 * it authenticates as GMAIL_USER and sends with From set to the
 * verified "Send mail as" alias (a@warlyworks.com). Gmail stores a copy in the
 * Sent folder automatically.
 */
import { randomUUID } from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import { readMailConfig, formatFrom, fromDomain, type MailConfig } from "./config";

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
  /** HTML part (sent alongside `text` as multipart/alternative). */
  html?: string;
  /** Message-ID (no angle brackets) of the email this one replies to. */
  inReplyTo?: string;
  /** Message-IDs of the whole thread so far, oldest first (no angle brackets). */
  references?: string[];
  headers?: Record<string, string>;
}

export interface SentMail {
  /** Message-ID without angle brackets. */
  messageId: string;
}

export interface Mailer {
  /** The From address mail goes out as. */
  readonly fromAddress: string;
  /** The From display name (used in "On …, Name <address> wrote:" quotes). */
  readonly fromName: string;
  send(mail: OutgoingMail): Promise<SentMail>;
}

/** Strip surrounding angle brackets / whitespace from a Message-ID. */
export function cleanMessageId(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim().replace(/^<+/, "").replace(/>+$/, "").trim();
  return trimmed.length ? trimmed.toLowerCase() : null;
}

/** Connection details for any SMTP server (Gmail, Spacemail, Zoho, ...). */
export interface SmtpSettings {
  host: string;
  port: number;
  /** true = implicit TLS (465); false = STARTTLS / plain (587, 25). */
  secure: boolean;
  user: string;
  pass: string;
  fromAddress: string;
  fromName: string;
}

/** Sends through any SMTP server, as `fromAddress`. */
export class SmtpMailer implements Mailer {
  readonly fromAddress: string;
  readonly fromName: string;
  private readonly transport: Transporter;

  constructor(private readonly smtp: SmtpSettings) {
    this.fromAddress = smtp.fromAddress;
    this.fromName = smtp.fromName;
    this.transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: { user: smtp.user, pass: smtp.pass },
      // Keep well inside the serverless function budget.
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 8000,
    });
  }

  async send(mail: OutgoingMail): Promise<SentMail> {
    // We mint the Message-ID ourselves so replies can be threaded back to the
    // exact message we stored.
    const messageId = `${randomUUID()}@${fromDomain(this.smtp)}`;
    const references = (mail.references ?? []).filter(Boolean).map((id) => `<${id}>`);
    await this.transport.sendMail({
      from: formatFrom(this.smtp),
      replyTo: this.smtp.fromAddress,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      ...(mail.html ? { html: mail.html } : {}),
      messageId: `<${messageId}>`,
      // Threading: mail apps (Gmail included) put this email in the same
      // conversation as the one it replies to.
      ...(mail.inReplyTo ? { inReplyTo: `<${mail.inReplyTo}>` } : {}),
      ...(references.length ? { references } : {}),
      headers: mail.headers,
    });
    return { messageId: messageId.toLowerCase() };
  }
}

/** The original env-configured Gmail account (GMAIL_USER + App Password). */
export class GmailSmtpMailer extends SmtpMailer {
  constructor(cfg: MailConfig) {
    super({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      user: cfg.user,
      pass: cfg.appPassword,
      fromAddress: cfg.fromAddress,
      fromName: cfg.fromName,
    });
  }
}

/** Real mailer from env, or null when Gmail credentials are not configured. */
export function getMailer(): Mailer | null {
  const cfg = readMailConfig();
  return cfg ? new GmailSmtpMailer(cfg) : null;
}

/** In-memory mailer for tests. Records everything it "sent". */
export class FakeMailer implements Mailer {
  readonly sent: Array<OutgoingMail & { messageId: string }> = [];
  failWith: Error | null = null;

  constructor(
    readonly fromAddress = "a@warlyworks.com",
    readonly fromName = "Arnav from WarlyWorks"
  ) {}

  async send(mail: OutgoingMail): Promise<SentMail> {
    if (this.failWith) throw this.failWith;
    const messageId = `fake-${this.sent.length + 1}@warlyworks.com`;
    this.sent.push({ ...mail, messageId });
    return { messageId };
  }
}
