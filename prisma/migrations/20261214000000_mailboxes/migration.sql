-- Sending mailboxes (Settings → Mailboxes). Additive only.
CREATE TABLE "Mailbox" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "fromName" TEXT NOT NULL,
    "smtpHost" TEXT NOT NULL,
    "smtpPort" INTEGER NOT NULL DEFAULT 465,
    "smtpSecure" BOOLEAN NOT NULL DEFAULT true,
    "imapHost" TEXT NOT NULL,
    "imapPort" INTEGER NOT NULL DEFAULT 993,
    "imapSecure" BOOLEAN NOT NULL DEFAULT true,
    "username" TEXT,
    "passwordEncrypted" TEXT NOT NULL,
    "dailyLimit" INTEGER NOT NULL DEFAULT 10,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "imapState" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "lastSyncError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Mailbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Mailbox_email_key" ON "Mailbox"("email");

-- Same as every other table: no Data API access (see 20260927000001_enable_rls).
ALTER TABLE "Mailbox" ENABLE ROW LEVEL SECURITY;

-- Per-mailbox daily counts filter sent mail by sender.
CREATE INDEX "EmailMessage_fromAddress_sentAt_idx" ON "EmailMessage"("fromAddress", "sentAt");
