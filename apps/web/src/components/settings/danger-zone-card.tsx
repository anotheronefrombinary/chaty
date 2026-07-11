"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PauseCircle, PlayCircle, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import {
  setAgentPaused as setAgentPausedApi,
  type TenantEnvelope,
} from "@/components/settings/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { getTenant } from "@/lib/tenant";

export function DangerZoneCard() {
  const qc = useQueryClient();
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant });

  const [pauseConfirm, setPauseConfirm] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteText, setDeleteText] = React.useState("");

  const isOwner = tenantQuery.data?.role === "owner";
  const paused = tenantQuery.data?.tenant.agentPaused ?? false;
  const workspaceName = tenantQuery.data?.tenant.name ?? "";

  const pauseMutation = useMutation({
    mutationFn: (next: boolean) => setAgentPausedApi(next),
    onSuccess: (data: TenantEnvelope) => {
      setPauseConfirm(false);
      toast.success(data.tenant.agentPaused ? "Agent paused" : "Agent resumed");
      qc.setQueryData(["tenant"], data);
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not change agent state"),
  });

  function onDeleteConfirm() {
    // Stub (SPEC §15.2 "delete workspace"): the destructive server path is
    // deliberately deferred — deleting a live tenant's data is irreversible and
    // handled by support for now. The strong-confirm UX is fully wired so the
    // real endpoint can drop in behind it later.
    setDeleteOpen(false);
    setDeleteText("");
    toast.message("Workspace deletion isn't self-serve yet", {
      description: "Email support@chaty.ge and we'll delete your workspace and data.",
    });
  }

  if (tenantQuery.isPending) {
    return <Skeleton className="h-56 w-full max-w-2xl" />;
  }

  if (!isOwner) {
    return (
      <Card className="max-w-2xl border-destructive/40">
        <CardHeader>
          <CardTitle className="text-base">Danger zone</CardTitle>
          <CardDescription>
            Only the workspace owner can pause the agent or delete the workspace.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card className="max-w-2xl border-destructive/40">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <TriangleAlert className="size-4 text-destructive" aria-hidden />
          Danger zone
        </CardTitle>
        <CardDescription>Actions here affect your live customers. Tread carefully.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {/* Pause / resume */}
        <div className="flex flex-col gap-3 rounded-lg border border-border p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">Agent status</span>
              {paused ? (
                <Badge variant="warning">Paused</Badge>
              ) : (
                <Badge variant="success">Live</Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {paused
                ? "Your agent is offline. Customers can still leave their details, but it won't reply."
                : "Pausing takes the agent offline for every channel. It stops replying and spends no credits."}
            </p>
          </div>
          {paused ? (
            <Button
              variant="outline"
              onClick={() => pauseMutation.mutate(false)}
              disabled={pauseMutation.isPending}
            >
              <PlayCircle aria-hidden />
              {pauseMutation.isPending ? "Resuming…" : "Resume agent"}
            </Button>
          ) : (
            <Button
              variant="outline"
              onClick={() => setPauseConfirm(true)}
              disabled={pauseMutation.isPending}
            >
              <PauseCircle aria-hidden />
              Pause agent
            </Button>
          )}
        </div>

        {/* Delete workspace (stub) */}
        <div className="flex flex-col gap-3 rounded-lg border border-destructive/40 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">Delete workspace</span>
            <p className="text-xs text-muted-foreground">
              Permanently remove this workspace and all its data — conversations,
              catalog, knowledge, orders. This can&apos;t be undone.
            </p>
          </div>
          <Button variant="destructive" onClick={() => setDeleteOpen(true)}>
            <Trash2 aria-hidden />
            Delete workspace
          </Button>
        </div>
      </CardContent>

      {/* Pause confirm */}
      <Dialog open={pauseConfirm} onOpenChange={setPauseConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Pause the agent?</DialogTitle>
            <DialogDescription>
              Your agent will stop replying on the widget and every connected
              channel until you resume it. Customers can still leave their contact
              details. You can resume any time.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setPauseConfirm(false)}
              disabled={pauseMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => pauseMutation.mutate(true)}
              disabled={pauseMutation.isPending}
            >
              {pauseMutation.isPending ? "Pausing…" : "Pause agent"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirm (type-to-confirm) */}
      <Dialog
        open={deleteOpen}
        onOpenChange={(open) => {
          setDeleteOpen(open);
          if (!open) setDeleteText("");
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this workspace?</DialogTitle>
            <DialogDescription>
              This permanently deletes <span className="font-medium">{workspaceName}</span>{" "}
              and everything in it. To confirm, type the workspace name below.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="delete-confirm">
              Type <span className="font-mono font-semibold">{workspaceName}</span> to confirm
            </Label>
            <Input
              id="delete-confirm"
              value={deleteText}
              onChange={(e) => setDeleteText(e.target.value)}
              autoComplete="off"
              placeholder={workspaceName}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={onDeleteConfirm}
              disabled={deleteText.trim() !== workspaceName.trim() || workspaceName === ""}
            >
              Delete workspace
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
