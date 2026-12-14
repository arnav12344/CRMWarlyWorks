import { describe, it, expect } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { FakeDb } from "./fakeDb";
import { sendMessage, releaseScheduled } from "../outreach";
import { FakeMailer } from "../mail/mailer";
import { MailerPool, chooseMailbox } from "../mail/mailboxes";
import { inSendingHours } from "../schedule";

const asDb = (db: FakeDb) => db as unknown as PrismaClient;
const NOW = new Date("2026-01-06T10:00:00Z"); // Tue 18:00 SGT, 10:00 London

function pool(limits: Record<string, number>) {
  const mailers: Record<string, FakeMailer> = {};
  const entries = Object.entries(limits).map(([address, dailyLimit]) => {
    mailers[address] = new FakeMailer(address, "Arnav Malhotra");
    return { address, dailyLimit, mailer: mailers[address] };
  });
  return { pool: new MailerPool(entries), mailers };
}

function seed(contactIds: string[]) {
  const db = new FakeDb();
  db.pipelineStages.push({ id: "st-contacted", name: "Contacted", role: "contacted", order: 1, isPositive: false, isTerminal: false });
  db.organizations.push({ id: "org1", name: "Acme Learning", city: "London" });
  for (const id of contactIds) {
    db.contacts.push({ id, organizationId: "org1", firstName: id, email: `${id}@acme.co.uk`, suppressed: false, pipelineStageId: null });
  }
  return db;
}

function queue(db: FakeDb, id: string, contactId: string, extra: Record<string, unknown> = {}) {
  db.messages.push({
    id,
    contactId,
    direction: "outbound",
    status: "queued",
    subject: "A game for your course",
    body: "Hello",
    createdAt: NOW,
    ...extra,
  });
}

describe("chooseMailbox", () => {
  const { pool: p } = pool({ "a@x.com": 2, "b@x.com": 2 });

  it("picks the least-used mailbox under its cap for a new contact", () => {
    const r = chooseMailbox(p, null, false, new Map([["a@x.com", 1], ["b@x.com", 0]]));
    expect(r.ok && r.entry.address).toBe("b@x.com");
  });

  it("skips a mailbox at its cap", () => {
    const r = chooseMailbox(p, null, false, new Map([["a@x.com", 0], ["b@x.com", 2]]));
    expect(r.ok && r.entry.address).toBe("a@x.com");
  });

  it("keeps a contact on their mailbox, and waits if it is at its cap", () => {
    const ok = chooseMailbox(p, "B@x.com", true, new Map([["a@x.com", 0], ["b@x.com", 1]]));
    expect(ok.ok && ok.entry.address).toBe("b@x.com");
    const full = chooseMailbox(p, "b@x.com", true, new Map([["a@x.com", 0], ["b@x.com", 2]]));
    expect(full.ok).toBe(false);
    expect(!full.ok && full.code).toBe("mailbox_limit");
  });

  it("never switches sender mid-thread when the original mailbox is gone", () => {
    const r = chooseMailbox(p, "old@x.com", true, new Map());
    expect(!r.ok && r.code).toBe("mailbox_unavailable");
    // ...but a brand-new thread to that contact may use another mailbox.
    const fresh = chooseMailbox(p, "old@x.com", false, new Map());
    expect(fresh.ok).toBe(true);
  });

  it("reports daily_limit when every mailbox is full", () => {
    const r = chooseMailbox(p, null, false, new Map([["a@x.com", 2], ["b@x.com", 2]]));
    expect(!r.ok && r.code).toBe("daily_limit");
  });
});

describe("sendMessage with several mailboxes", () => {
  it("spreads new contacts across mailboxes and records the sender", async () => {
    const db = seed(["c1", "c2"]);
    queue(db, "m1", "c1");
    queue(db, "m2", "c2");
    const { pool: p, mailers } = pool({ "a@x.com": 5, "b@x.com": 5 });
    const r1 = await sendMessage(asDb(db), "m1", { mailer: null, pool: p, now: NOW });
    const r2 = await sendMessage(asDb(db), "m2", { mailer: null, pool: p, now: NOW });
    expect(r1.ok && r2.ok).toBe(true);
    expect(new Set([r1.fromAddress, r2.fromAddress])).toEqual(new Set(["a@x.com", "b@x.com"]));
    expect(mailers["a@x.com"].sent).toHaveLength(1);
    expect(mailers["b@x.com"].sent).toHaveLength(1);
    expect(db.messages.find((m) => m.id === "m1")?.fromAddress).toBe(r1.fromAddress);
  });

  it("sends a follow-up from the mailbox that sent the first email", async () => {
    const db = seed(["c1"]);
    queue(db, "m1", "c1");
    const { pool: p, mailers } = pool({ "a@x.com": 5, "b@x.com": 5 });
    const first = await sendMessage(asDb(db), "m1", { mailer: null, pool: p, now: NOW });
    queue(db, "m2", "c1", { parentMessageId: "m1", body: "Any thoughts?" });
    // Make the other mailbox the less-used one so a naive pick would switch.
    const other = first.fromAddress === "a@x.com" ? "b@x.com" : "a@x.com";
    const second = await sendMessage(asDb(db), "m2", { mailer: null, pool: p, now: new Date(NOW.getTime() + 60_000) });
    expect(second.ok).toBe(true);
    expect(second.fromAddress).toBe(first.fromAddress);
    expect(mailers[other].sent).toHaveLength(0);
    expect(mailers[first.fromAddress!].sent[1].subject).toMatch(/^Re: /);
  });

  it("holds a contact's email when their mailbox hit its own cap", async () => {
    const db = seed(["c1", "c2"]);
    const { pool: p } = pool({ "a@x.com": 1 });
    queue(db, "m1", "c1");
    queue(db, "m2", "c2");
    expect((await sendMessage(asDb(db), "m1", { mailer: null, pool: p, now: NOW })).ok).toBe(true);
    const blocked = await sendMessage(asDb(db), "m2", { mailer: null, pool: p, now: NOW });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("daily_limit");
    expect(db.messages.find((m) => m.id === "m2")?.status).toBe("queued");
  });
});

describe("releaseScheduled with automatic sequences", () => {
  function seqMessage(db: FakeDb, id: string, contactId: string) {
    db.enrollments.push({ id: `e-${id}`, contactId, sequenceId: "seq1", status: "active", currentStep: 1 });
    queue(db, id, contactId, { sequenceEnrollmentId: `e-${id}`, scheduledFor: null });
  }

  it("leaves unscheduled sequence emails for a click when auto-send is off", async () => {
    const db = seed(["c1"]);
    seqMessage(db, "m1", "c1");
    const { pool: p, mailers } = pool({ "a@x.com": 5 });
    const run = await releaseScheduled(asDb(db), { mailer: null, pool: p, now: NOW });
    expect(run.sent).toBe(0);
    expect(mailers["a@x.com"].sent).toHaveLength(0);
  });

  it("sends them on its own when auto-send is on, one per mailbox per tick", async () => {
    const db = seed(["c1", "c2", "c3"]);
    seqMessage(db, "m1", "c1");
    seqMessage(db, "m2", "c2");
    seqMessage(db, "m3", "c3");
    const { pool: p } = pool({ "a@x.com": 5, "b@x.com": 5 });
    const run = await releaseScheduled(asDb(db), { mailer: null, pool: p, now: NOW, autoSequence: true, max: p.size });
    expect(run.sent).toBe(2);
    expect(db.messages.filter((m) => m.status === "sent")).toHaveLength(2);
  });

  it("does not auto-send one-off emails without a schedule", async () => {
    const db = seed(["c1"]);
    queue(db, "m1", "c1", { scheduledFor: null });
    const { pool: p } = pool({ "a@x.com": 5 });
    const run = await releaseScheduled(asDb(db), { mailer: null, pool: p, now: NOW, autoSequence: true });
    expect(run.sent).toBe(0);
  });

  it("keeps going past a contact whose mailbox is full", async () => {
    const db = seed(["c1", "c2"]);
    // c1 was emailed earlier today from a@, which is now at its cap of 1.
    db.messages.push({ id: "old", contactId: "c1", direction: "outbound", status: "sent", subject: "Hi", body: "Hi", fromAddress: "a@x.com", sentAt: new Date(NOW.getTime() - 3600_000), messageIdHeader: "old@x.com", createdAt: NOW });
    seqMessage(db, "m1", "c1");
    seqMessage(db, "m2", "c2");
    const { pool: p, mailers } = pool({ "a@x.com": 1, "b@x.com": 5 });
    const run = await releaseScheduled(asDb(db), { mailer: null, pool: p, now: NOW, autoSequence: true });
    expect(run.failed).toBe(0);
    expect(mailers["b@x.com"].sent).toHaveLength(1);
    expect(db.messages.find((m) => m.id === "m1")?.status).toBe("queued");
  });
});

describe("inSendingHours", () => {
  it("is weekdays 09:00-17:00 in the given timezone", () => {
    expect(inSendingHours(NOW, "Europe/London")).toBe(true); // Tue 10:00
    expect(inSendingHours(NOW, "Asia/Singapore")).toBe(false); // Tue 18:00
    expect(inSendingHours(new Date("2026-01-10T10:00:00Z"), "Europe/London")).toBe(false); // Saturday
  });
});
