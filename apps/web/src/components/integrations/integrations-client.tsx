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
  mintTelegramLink,
  upsertRoute,
  type MintLinkResult,
  type NotificationRoute,
} from "./api";
import { CatalogPanel } from "./catalog-panel";
import { ChannelsPanel } from "./channels-panel";
import { TelegramInboxPanel } from "./telegram-inbox-panel";

const QK = ["integrations"] as const;

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

function routeChatId(r: NotificationRoute): string {
  const c = r.target.chat_id;
  return c === undefined || c === null ? "—" : String(c);
}
function routeThread(r: NotificationRoute): string | null {
  const t = r.target.message_thread_id;
  return typeof t === "number" ? String(t) : null;
}

export function IntegrationsClient() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: QK, queryFn: getIntegrations });
  const [link, setLink] = useState<MintLinkResult | null>(null);
  const [spreadsheet, setSpreadsheet] = useState("");
  const [sheetName, setSheetName] = useState("");
  const [threadInputs, setThreadInputs] = useState<Record<string, string>>({});

  const invalidate = () => qc.invalidateQueries({ queryKey: QK });

  const mintLink = useMutation({
    mutationFn: mintTelegramLink,
    onSuccess: (r) => setLink(r),
    onError: (e) => toast.error(errMessage(e)),
  });
  const removeRoute = useMutation({
    mutationFn: deleteRoute,
    onSuccess: () => {
      toast.success("Route removed.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const setTopic = useMutation({
    mutationFn: (v: { id: string; event: string; thread: string }) =>
      upsertRoute({
        event: v.event as never,
        channel: "telegram",
        target: { message_thread_id: Number(v.thread) },
      }),
    onSuccess: () => {
      toast.success("Topic saved.");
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

  const tgRoutes = data?.telegram.routes ?? [];
  const sheetRoutes = data?.sheets.routes ?? [];

  const telegramStatus: { tone: StatusTone; label: string } = data?.telegram.configured
    ? { tone: "live", label: tgRoutes.length > 0 ? "Live" : "Bot live" }
    : { tone: "off", label: "Not configured" };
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
        {/* Telegram groups */}
        <IntegrationRow
          monogram="TG"
          name="Telegram groups"
          meta={
            tgRoutes.length > 0
              ? `${tgRoutes.length} group${tgRoutes.length === 1 ? "" : "s"} linked`
              : "New orders, with action buttons"
          }
          status={telegramStatus}
        >
          <p className="text-muted-foreground text-sm">
            Connect your Telegram, then add{" "}
            {data?.telegram.botUsername ? `@${data.telegram.botUsername}` : "the platform bot"} to your
            team group — it captures the group automatically.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => mintLink.mutate()} disabled={mintLink.isPending}>
              {mintLink.isPending ? "Generating…" : "Connect my Telegram"}
            </Button>
            <span className="text-muted-foreground text-xs">
              One-time link · expires in 15 min · single-use.
            </span>
          </div>
          {link && (
            <div className="bg-secondary flex flex-col gap-2 rounded-md p-3 text-sm">
              {link.deepLink ? (
                <>
                  <p>Open this link in Telegram to link your account:</p>
                  <a
                    className="text-brand break-all underline"
                    href={link.deepLink}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {link.deepLink}
                  </a>
                  <Button size="sm" variant="outline" className="w-fit" onClick={() => copy(link.deepLink!)}>
                    Copy link
                  </Button>
                </>
              ) : (
                <>
                  <p>
                    Bot username not configured yet. Open a chat with the platform bot and send{" "}
                    <code className="bg-background rounded px-1">/start {link.nonce}</code>
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() => copy(`/start ${link.nonce}`)}
                  >
                    Copy command
                  </Button>
                </>
              )}
            </div>
          )}
          <RouteList
            title="Linked groups"
            routes={tgRoutes}
            loading={isLoading}
            emptyHint="No groups yet — add the bot to a team group to capture it."
            renderExtra={(r) => (
              <div className="flex items-center gap-2">
                <Input
                  className="h-8 w-28"
                  placeholder="topic id"
                  defaultValue={routeThread(r) ?? ""}
                  onChange={(e) => setThreadInputs((s) => ({ ...s, [r.id]: e.target.value }))}
                  aria-label="Forum topic id"
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setTopic.mutate({
                      id: r.id,
                      event: r.event,
                      thread: threadInputs[r.id] ?? routeThread(r) ?? "",
                    })
                  }
                  disabled={setTopic.isPending}
                >
                  Set topic
                </Button>
              </div>
            )}
            onDelete={(id) => removeRoute.mutate(id)}
            describe={(r) =>
              `${r.event} → chat ${routeChatId(r)}${routeThread(r) ? ` · topic ${routeThread(r)}` : ""}`
            }
          />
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
