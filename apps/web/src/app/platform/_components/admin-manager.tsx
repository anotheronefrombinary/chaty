"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Trash2, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface AdminRow {
  userId: string;
  email: string | null;
  name: string | null;
  createdAt: string;
}

/**
 * Manage the platform-admin allowlist (SPEC §15.4 identity). The FIRST admin is
 * seeded by SQL (chicken-and-egg — see lib/platform/README.md); this UI grants
 * and revokes additional admins. The server refuses to revoke the last admin.
 */
export function AdminManager({
  admins,
  currentUserId,
}: {
  admins: AdminRow[];
  currentUserId: string;
}) {
  const router = useRouter();
  const [email, setEmail] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    try {
      const res = await fetch("/api/platform/admins", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(body.message ?? "grant failed");
      toast.success("Platform admin granted.");
      setEmail("");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not grant admin.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(userId: string) {
    if (!window.confirm("Revoke platform-admin from this user?")) return;
    setBusy(true);
    try {
      const res = await fetch("/api/platform/admins", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) throw new Error(body.message ?? "revoke failed");
      toast.success("Platform admin revoked.");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not revoke admin.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <form onSubmit={add} className="flex items-center gap-2">
        <Input
          type="email"
          placeholder="grant by email…"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="max-w-xs"
        />
        <Button type="submit" disabled={busy || !email.trim()}>
          <UserPlus className="size-4" />
          Grant
        </Button>
      </form>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {admins.map((a) => (
          <li key={a.userId} className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">
                {a.email ?? a.userId}
                {a.userId === currentUserId ? (
                  <span className="ml-2 text-xs text-muted-foreground">(you)</span>
                ) : null}
              </div>
              {a.name ? (
                <div className="truncate text-xs text-muted-foreground">{a.name}</div>
              ) : null}
            </div>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => remove(a.userId)}
              disabled={busy}
              aria-label="Revoke admin"
            >
              <Trash2 className="size-4" />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
