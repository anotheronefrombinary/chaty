"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Send, Sheet } from "lucide-react";

import { cn } from "@/lib/utils";
import { getOrderConnections, type OrderConnections } from "./api";

/**
 * The §15.2 "connection banners" strip above the orders table: shows whether the
 * tenant's Telegram inbox and Google Sheet are linked for order sync. Reads
 * /api/admin/orders/connections — Telegram is "linked" once the group-inbox has a
 * pinned Orders topic (new order alerts post there). Silent while loading; a
 * failed fetch simply renders nothing (the table is still fully usable).
 */
export function ConnectionBanners() {
  const query = useQuery({
    queryKey: ["orders", "connections"],
    queryFn: getOrderConnections,
    staleTime: 60_000,
  });

  if (query.isPending || query.isError || !query.data) return null;
  const { telegram, sheets } = query.data;

  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      <ConnectionChip
        icon={<Send className="size-4" aria-hidden />}
        label="Telegram"
        linked={telegram.linked}
        linkedHint="New orders post to your Orders topic"
        unlinkedHint="Set up your Telegram inbox in Integrations to get order alerts"
      />
      <ConnectionChip
        icon={<Sheet className="size-4" aria-hidden />}
        label="Google Sheets"
        linked={sheets.linked}
        linkedHint="New orders and status changes sync to your sheet"
        unlinkedHint="Share a spreadsheet with the service account to sync"
      />
    </div>
  );
}

function ConnectionChip({
  icon,
  label,
  linked,
  linkedHint,
  unlinkedHint,
}: {
  icon: React.ReactNode;
  label: string;
  linked: boolean;
  linkedHint: string;
  unlinkedHint: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-1 items-center gap-2.5 rounded-lg border px-3 py-2 text-sm",
        linked
          ? "border-success/40 bg-success/10"
          : "border-dashed border-border bg-muted/40",
      )}
    >
      <span
        className={cn(
          "shrink-0",
          linked ? "text-success-foreground" : "text-muted-foreground",
        )}
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="font-medium">{label}</span>
          {linked ? (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-success-foreground">
              <CheckCircle2 className="size-3.5" aria-hidden />
              Linked
            </span>
          ) : (
            <span className="text-xs font-medium text-muted-foreground">
              Not linked
            </span>
          )}
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {linked ? linkedHint : unlinkedHint}
        </p>
      </div>
    </div>
  );
}
