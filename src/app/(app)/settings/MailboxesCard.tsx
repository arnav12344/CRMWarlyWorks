"use client";

import * as React from "react";
import { Inbox, Loader2, Plus, Send, Pencil, Trash2, AlertTriangle, Check } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";
import { Dialog } from "@/components/ui/Dialog";

interface MailboxItem {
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
  sentToday: number;
}

interface FormState {
  id?: string;
  email: string;
  fromName: string;
  smtpHost: string;
  smtpPort: string;
  smtpSecure: boolean;
  imapHost: string;
  imapPort: string;
  imapSecure: boolean;
  username: string;
  password: string;
  dailyLimit: string;
  active: boolean;
}

/** Defaults for a new mailbox: Spacemail (Spaceship) settings, 10 a day. */
const EMPTY: FormState = {
  email: "",
  fromName: "Arnav Malhotra",
  smtpHost: "mail.spacemail.com",
  smtpPort: "465",
  smtpSecure: true,
  imapHost: "mail.spacemail.com",
  imapPort: "993",
  imapSecure: true,
  username: "",
  password: "",
  dailyLimit: "10",
  active: true,
};

function toForm(m: MailboxItem): FormState {
  return {
    id: m.id,
    email: m.email,
    fromName: m.fromName,
    smtpHost: m.smtpHost,
    smtpPort: String(m.smtpPort),
    smtpSecure: m.smtpSecure,
    imapHost: m.imapHost,
    imapPort: String(m.imapPort),
    imapSecure: m.imapSecure,
    username: m.username ?? "",
    password: "",
    dailyLimit: String(m.dailyLimit),
    active: m.active,
  };
}

/**
 * Settings → Mailboxes: the addresses outreach is sent from. Each has its own
 * daily cap; new contacts are spread across the active ones, and everyone
 * keeps hearing from the same mailbox for the whole thread.
 */
export function MailboxesCard() {
  const [items, setItems] = React.useState<MailboxItem[] | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [form, setForm] = React.useState<FormState | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [notes, setNotes] = React.useState<Record<string, { ok: boolean; text: string }>>({});

  const load = React.useCallback(async () => {
    try {
      const res = await fetch("/api/mailboxes", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not load mailboxes.");
      setItems(data.mailboxes as MailboxItem[]);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!form) return;
    setSaving(true);
    setFormError(null);
    const body = {
      ...(form.id ? { id: form.id } : {}),
      email: form.email,
      fromName: form.fromName,
      smtpHost: form.smtpHost,
      smtpPort: Number(form.smtpPort),
      smtpSecure: form.smtpSecure,
      imapHost: form.imapHost,
      imapPort: Number(form.imapPort),
      imapSecure: form.imapSecure,
      username: form.username.trim() || null,
      ...(form.password ? { password: form.password } : {}),
      dailyLimit: Number(form.dailyLimit),
      active: form.active,
    };
    const res = await fetch("/api/mailboxes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) {
      setFormError(data.error ?? "Could not save.");
      return;
    }
    setForm(null);
    await load();
  }

  async function toggleActive(m: MailboxItem) {
    setBusyId(m.id);
    await fetch("/api/mailboxes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...toForm(m), smtpPort: m.smtpPort, imapPort: m.imapPort, password: undefined, active: !m.active, dailyLimit: m.dailyLimit, username: m.username }),
    });
    setBusyId(null);
    await load();
  }

  async function remove(m: MailboxItem) {
    if (!window.confirm(`Remove ${m.email}? Emails already sent from it stay in the history. Replies to it will no longer be read.`)) return;
    setBusyId(m.id);
    await fetch(`/api/mailboxes?id=${encodeURIComponent(m.id)}`, { method: "DELETE" });
    setBusyId(null);
    await load();
  }

  async function test(m: MailboxItem) {
    setBusyId(m.id);
    setNotes((n) => ({ ...n, [m.id]: { ok: true, text: "Testing…" } }));
    const res = await fetch("/api/mailboxes/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: m.id }),
    });
    const data = await res.json().catch(() => ({}));
    setBusyId(null);
    setNotes((n) => ({
      ...n,
      [m.id]: res.ok
        ? { ok: true, text: `Works. Test email sent to ${data.to} — open it and check "Show original" for SPF, DKIM and DMARC PASS.` }
        : { ok: false, text: data.error ?? "Test failed." },
    }));
  }

  const totalCap = (items ?? []).filter((m) => m.active).reduce((s, m) => s + m.dailyLimit, 0);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Inbox className="h-4 w-4 text-brand-900" aria-hidden /> Mailboxes
          {items && items.some((m) => m.active) ? (
            <Badge tone="success">{items.filter((m) => m.active).length} active · up to {totalCap}/day</Badge>
          ) : (
            <Badge tone="warning">None active</Badge>
          )}
        </CardTitle>
        <CardDescription>
          The addresses your outreach is sent from. New contacts are spread across the active mailboxes (the least-used
          one under its daily limit); everyone keeps hearing from the same mailbox for the whole thread, and replies are
          read from each one. Keep new, un-warmed mailboxes at 5–10 a day. Passwords are encrypted and never shown again.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loadError ? (
          <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span>{loadError}</span>
          </div>
        ) : null}
        {items === null && !loadError ? (
          <p className="flex items-center gap-2 text-sm text-gray-600">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…
          </p>
        ) : null}
        {items && items.length === 0 ? (
          <p className="text-sm text-gray-700">No mailboxes yet. Add one to start sending.</p>
        ) : null}
        {items && items.length > 0 ? (
          <ul className="divide-y divide-gray-200 rounded-xl border border-gray-200">
            {items.map((m) => (
              <li key={m.id} className="space-y-2 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-gray-900">{m.email}</span>
                  {m.active ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Paused</Badge>}
                  <Badge tone={m.sentToday >= m.dailyLimit ? "warning" : "info"}>
                    {m.sentToday}/{m.dailyLimit} today
                  </Badge>
                  {m.lastSyncError ? <Badge tone="danger">Reply sync error</Badge> : null}
                </div>
                <p className="text-xs text-gray-600">
                  {m.fromName} · SMTP {m.smtpHost}:{m.smtpPort} · IMAP {m.imapHost}:{m.imapPort}
                  {m.lastSyncedAt ? ` · replies checked ${new Date(m.lastSyncedAt).toLocaleString()}` : " · replies not checked yet"}
                </p>
                {m.lastSyncError ? <p className="text-xs text-red-800">{m.lastSyncError}</p> : null}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={() => test(m)} disabled={busyId !== null}>
                    {busyId === m.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Send className="h-3.5 w-3.5" aria-hidden />}
                    Test
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => setForm(toForm(m))} disabled={busyId !== null}>
                    <Pencil className="h-3.5 w-3.5" aria-hidden /> Edit
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => toggleActive(m)} disabled={busyId !== null}>
                    {m.active ? "Pause" : "Turn on"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => remove(m)} disabled={busyId !== null}>
                    <Trash2 className="h-3.5 w-3.5" aria-hidden /> Remove
                  </Button>
                </div>
                {notes[m.id] ? (
                  <p role="status" className={notes[m.id].ok ? "text-sm text-emerald-800" : "text-sm text-red-800"}>
                    {notes[m.id].text}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        <Button onClick={() => { setFormError(null); setForm({ ...EMPTY }); }}>
          <Plus className="h-4 w-4" aria-hidden /> Add mailbox
        </Button>
      </CardContent>

      <Dialog
        open={form !== null}
        onClose={() => setForm(null)}
        title={form?.id ? `Edit ${form.email}` : "Add mailbox"}
        description="Server settings are pre-filled for Spacemail. For another host, copy them from its IMAP/SMTP help page."
      >
        {form ? (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Email address">
                <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="arnav@legamekhel.com" />
              </Field>
              <Field label="Sender name (what prospects see)">
                <Input value={form.fromName} onChange={(e) => setForm({ ...form, fromName: e.target.value })} />
              </Field>
              <Field label={form.id ? "Password (leave blank to keep)" : "Password"}>
                <Input type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
              </Field>
              <Field label="Emails per day from this mailbox">
                <Input type="number" min={0} max={200} value={form.dailyLimit} onChange={(e) => setForm({ ...form, dailyLimit: e.target.value })} />
              </Field>
              <Field label="SMTP server (sending)">
                <Input value={form.smtpHost} onChange={(e) => setForm({ ...form, smtpHost: e.target.value })} />
              </Field>
              <Field label="SMTP port">
                <Input type="number" value={form.smtpPort} onChange={(e) => setForm({ ...form, smtpPort: e.target.value, smtpSecure: e.target.value === "465" })} />
              </Field>
              <Field label="IMAP server (reading replies)">
                <Input value={form.imapHost} onChange={(e) => setForm({ ...form, imapHost: e.target.value })} />
              </Field>
              <Field label="IMAP port">
                <Input type="number" value={form.imapPort} onChange={(e) => setForm({ ...form, imapPort: e.target.value, imapSecure: e.target.value !== "143" })} />
              </Field>
              <Field label="Login name (only if different from the email)">
                <Input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
              </Field>
              <label className="flex items-center gap-2 self-end pb-2 text-sm text-gray-800">
                <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
                Active (used for sending)
              </label>
            </div>
            {formError ? (
              <p role="alert" className="text-sm text-red-800">
                {formError}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setForm(null)}>
                Cancel
              </Button>
              <Button onClick={save} disabled={saving}>
                {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Check className="h-4 w-4" aria-hidden />}
                Save mailbox
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </Card>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium text-gray-700">{label}</span>
      {children}
    </label>
  );
}
