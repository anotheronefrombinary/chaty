"use client";

/**
 * Integrations directory (SPEC §11 / §14.4 / §15.2): a flat, progressively-
 * disclosed list of Channels, Catalog, and Order-alert integrations. Server-side
 * enforcement is the API layer's job; this is the operator UI over it.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api";
import { IntegrationRow, IntegrationSection, type StatusTone } from "./integration-row";
import {
  connectSheets,
  deleteRoute,
  disconnectSheets,
  getIntegrations,
  type NotificationRoute,
} from "./api";
import { CatalogPanel } from "./catalog-panel";
import { ChannelsPanel } from "./channels-panel";
import { TelegramInboxPanel } from "./telegram-inbox-panel";

const QK = ["integrations"] as const;

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

export function IntegrationsClient() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: QK, queryFn: getIntegrations });
  const [spreadsheet, setSpreadsheet] = useState("");
  const [sheetName, setSheetName] = useState("");

  const invalidate = () => qc.invalidateQueries({ queryKey: QK });

  const removeRoute = useMutation({
    mutationFn: deleteRoute,
    onSuccess: () => {
      toast.success("Route removed.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const connect = useMutation({
    mutationFn: () =>
      connectSheets({ spreadsheet, ...(sheetName ? { sheetName } : {}), events: ["new_order"] }),
    onSuccess: () => {
      toast.success("Spreadsheet connected.");
      setSpreadsheet("");
      setSheetName("");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const disconnect = useMutation({
    mutationFn: disconnectSheets,
    onSuccess: () => {
      toast.success("Spreadsheet disconnected.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => toast.success("Copied."),
      () => toast.error("Couldn't copy."),
    );
  };

  const sheetRoutes = data?.sheets.routes ?? [];

  // Live = a sheet is linked; else distinguish "you haven't connected one" from
  // "this deployment has no Google service account, so it's unavailable here".
  const sheetsStatus: { tone: StatusTone; label: string } =
    sheetRoutes.length > 0
      ? { tone: "live", label: "Connected" }
      : data?.sheets.configured === false
        ? { tone: "off", label: "Not available" }
        : { tone: "off", label: "Not connected" };

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-10 p-4 sm:p-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Integrations</h1>
        <p className="text-muted-foreground text-sm">
          Connect where customers reach you, sync your catalog, then route order alerts.
        </p>
      </header>

      {/* ---- Customer channels (SPEC §11.1) ---- */}
      <ChannelsPanel />

      {/* ---- Telegram inbox: group-pool (SPEC §11.1 group-inbox) ---- */}
      <TelegramInboxPanel />

      {/* ---- Product catalog sync (SPEC §11.2) ---- */}
      <CatalogPanel />

      {/* ---- Order alerts (SPEC §11.3) ---- */}
      <IntegrationSection
        title="Order alerts"
        intro="Get new orders where your team already works — with Confirm / Cancel / Mark-shipped built in."
      >
        {/* Telegram — order alerts now post to the group-inbox Orders topic (SPEC §11 group-inbox) */}
        <IntegrationRow
          monogram="TG"
          name="Telegram"
          meta="Orders post to your Telegram inbox"
          status={{ tone: "off", label: "Via inbox" }}
        >
          <p className="text-muted-foreground text-sm">
            New orders post automatically to the pinned{" "}
            <span className="text-foreground font-medium">Orders</span> topic in your Telegram inbox,
            with the order details and a link. Set up the groups under{" "}
            <span className="text-foreground font-medium">Telegram inbox</span> above — no separate
            connection needed here.
          </p>
        </IntegrationRow>

        {/* Google Sheets */}
        <IntegrationRow
          monogram="GS"
          name="Google Sheets"
          meta="A row per order, status kept in sync"
          status={sheetsStatus}
        >
          <div className="flex flex-col gap-1">
            <Label>Share the sheet (Editor) with</Label>
            {data?.sheets.serviceAccountEmail ? (
              <div className="flex flex-wrap items-center gap-2">
                <code className="bg-secondary rounded px-2 py-1 text-sm break-all">
                  {data.sheets.serviceAccountEmail}
                </code>
                <Button size="sm" variant="outline" onClick={() => copy(data.sheets.serviceAccountEmail!)}>
                  Copy
                </Button>
              </div>
            ) : (
              <p className="text-muted-foreground text-sm">
                The service account is not configured on this deployment yet.
              </p>
            )}
          </div>

          <div className="flex flex-col gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="ss">Spreadsheet link or id</Label>
                <Input
                  id="ss"
                  value={spreadsheet}
                  onChange={(e) => setSpreadsheet(e.target.value)}
                  placeholder="https://docs.google.com/spreadsheets/d/…"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="tab">Tab name (optional)</Label>
                <Input
                  id="tab"
                  value={sheetName}
                  onChange={(e) => setSheetName(e.target.value)}
                  placeholder="Orders"
                />
              </div>
            </div>
            <div className="flex gap-2">
              <Button
                onClick={() => connect.mutate()}
                disabled={connect.isPending || spreadsheet.trim() === ""}
              >
                {connect.isPending ? "Connecting…" : "Connect spreadsheet"}
              </Button>
              {sheetRoutes.length > 0 && (
                <Button
                  variant="destructive"
                  onClick={() => disconnect.mutate()}
                  disabled={disconnect.isPending}
                >
                  Disconnect
                </Button>
              )}
            </div>
          </div>

          <RouteList
            title="Connected sheets"
            routes={sheetRoutes}
            loading={isLoading}
            emptyHint="No spreadsheet connected yet."
            onDelete={(id) => removeRoute.mutate(id)}
            describe={(r) => `${r.event} → ${String(r.target.spreadsheet_id ?? "?")}`}
          />
        </IntegrationRow>
      </IntegrationSection>
    </div>
  );
}

function RouteList({
  title,
  routes,
  loading,
  emptyHint,
  onDelete,
  describe,
  renderExtra,
}: {
  title: string;
  routes: NotificationRoute[];
  loading: boolean;
  emptyHint: string;
  onDelete: (id: string) => void;
  describe: (r: NotificationRoute) => string;
  renderExtra?: (r: NotificationRoute) => React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium">{title}</p>
      {loading ? (
        <p className="text-muted-foreground text-sm">Loading…</p>
      ) : routes.length === 0 ? (
        <p className="text-muted-foreground text-sm">{emptyHint}</p>
      ) : (
        <ul className="divide-border flex flex-col divide-y">
          {routes.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0">
              <span className="font-mono text-xs break-all">{describe(r)}</span>
              <div className="flex items-center gap-2">
                {renderExtra?.(r)}
                <Button size="sm" variant="ghost" onClick={() => onDelete(r.id)}>
                  Remove
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
