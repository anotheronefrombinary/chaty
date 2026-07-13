"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { toast } from "sonner";

import { ONBOARDING_REDIRECT_FLAG } from "@/components/onboarding/onboarding-gate";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { CURRENCIES } from "@/lib/format";
import {
  announceWorkspaceChange,
  createWorkspace,
  listWorkspaces,
  switchWorkspace,
} from "@/lib/workspaces";

/**
 * Topbar workspace switcher (v1.2 multi-workspace). Lists the account's
 * workspaces, switches the server-side active-workspace cookie, and offers
 * "New workspace". A switch/create leaves via a FULL page load (never a soft
 * navigation): every cached query and module-level assertion in this tab is
 * tenant-stale the instant the cookie flips, and a hard load resets all of it
 * atomically. Other tabs are reloaded via announceWorkspaceChange().
 */
export function WorkspaceSwitcher({ fallbackName }: { fallbackName: string }) {
  const [createOpen, setCreateOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const { data } = useQuery({
    queryKey: ["workspaces"],
    queryFn: listWorkspaces,
    staleTime: 60_000,
  });
  const workspaces = data?.workspaces ?? [];
  const active = workspaces.find((w) => w.active);

  function rearmOnboardingGate() {
    try {
      window.sessionStorage.removeItem(ONBOARDING_REDIRECT_FLAG);
    } catch {
      /* sessionStorage unavailable — the gate just stays disarmed */
    }
  }

  async function handleSwitch(tenantId: string) {
    if (busy || tenantId === active?.tenant.id) return;
    setBusy(true);
    try {
      await switchWorkspace(tenantId);
    } catch {
      toast.error("Could not switch workspace");
      setBusy(false);
      return;
    }
    rearmOnboardingGate();
    announceWorkspaceChange();
    window.location.assign("/overview");
    // no setBusy(false): the page is unloading
  }

  return (
    <>
      <DropdownMenu className="max-w-full">
        <DropdownMenuTrigger
          aria-label="Switch workspace"
          className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="truncate" title={active?.tenant.name ?? fallbackName}>
            {active?.tenant.name ?? fallbackName}
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
          {workspaces.map((w) => (
            <DropdownMenuItem
              key={w.tenant.id}
              onSelect={() => void handleSwitch(w.tenant.id)}
            >
              <span className="max-w-52 truncate">{w.tenant.name}</span>
              {w.active ? <Check className="ml-auto size-4" aria-hidden /> : null}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
            <Plus aria-hidden />
            New workspace
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <CreateWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => {
          rearmOnboardingGate();
          announceWorkspaceChange();
          window.location.assign("/onboarding");
        }}
      />
    </>
  );
}

function CreateWorkspaceDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const [name, setName] = React.useState("");
  const [currency, setCurrency] = React.useState("GEL");
  const [submitting, setSubmitting] = React.useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length < 2) {
      toast.error("Enter the business name");
      return;
    }
    setSubmitting(true);
    try {
      await createWorkspace({ businessName: trimmed, currency });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not create workspace",
      );
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
    onOpenChange(false);
    setName("");
    onCreated();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>
            A separate shop or company — its own catalog, knowledge, agent,
            credits, and billing.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4" noValidate>
          <div className="flex flex-col gap-2">
            <Label htmlFor="ws-name">Business name</Label>
            <Input
              id="ws-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Second Shop"
              maxLength={120}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="ws-currency">Default currency</Label>
            <Select
              id="ws-currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            >
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          </div>
          <Button type="submit" disabled={submitting} className="mt-2">
            {submitting ? "Creating…" : "Create workspace"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
