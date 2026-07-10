"use client";

/**
 * Integrations panel (SPEC §11.3 / §14.4 / §15.2): the add-@PlatformBot member
 * link + group/topic routing, and the Google Sheets connect flow. Server-side
 * enforcement is the API layer's job; this is the operator UI over it.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api";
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

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 p-4 sm:p-6">
      <header>
        <h1 className="text-2xl font-semibold">Integrations</h1>
        <p className="text-muted-foreground text-sm">
          Connect customer channels and your product catalog, then wire order alerts to Telegram and
          Google Sheets.
        </p>
      </header>

      {/* ---- Customer channels (SPEC §11.1) ---- */}
      <ChannelsPanel />

      {/* ---- Product catalog sync (SPEC §11.2) ---- */}
      <CatalogPanel />

      {/* ---- Telegram order notifications (SPEC §11.3) ---- */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <CardTitle>Telegram order notifications</CardTitle>
            <Badge variant={data?.telegram.configured ? "default" : "secondary"}>
              {data?.telegram.configured ? "Bot live" : "Bot not configured"}
            </Badge>
          </div>
          <CardDescription>
            Connect your Telegram, then add{" "}
            {data?.telegram.botUsername ? `@${data.telegram.botUsername}` : "the platform bot"} to your
            team group. New orders arrive with Confirm / Cancel / Mark-shipped buttons.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => mintLink.mutate()} disabled={mintLink.isPending}>
                {mintLink.isPending ? "Generating…" : "Connect my Telegram"}
              </Button>
              <span className="text-muted-foreground text-xs">
                One-time link, expires in 15 minutes, single-use.
              </span>
            </div>
            {link && (
              <div className="bg-muted flex flex-col gap-2 rounded-md p-3 text-sm">
                {link.deepLink ? (
                  <>
                    <p>Open this link in Telegram to link your account:</p>
                    <a className="text-primary break-all underline" href={link.deepLink} target="_blank" rel="noreferrer">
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
                    <Button size="sm" variant="outline" className="w-fit" onClick={() => copy(`/start ${link.nonce}`)}>
                      Copy command
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>

          <RouteList
            title="Linked Telegram groups"
            routes={data?.telegram.routes ?? []}
            loading={isLoading}
            emptyHint="Add the bot to a group as a linked member — it captures the group automatically."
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
                  onClick={() => setTopic.mutate({ id: r.id, event: r.event, thread: threadInputs[r.id] ?? routeThread(r) ?? "" })}
                  disabled={setTopic.isPending}
                >
                  Set topic
                </Button>
              </div>
            )}
            onDelete={(id) => removeRoute.mutate(id)}
            describe={(r) => `${r.event} → chat ${routeChatId(r)}${routeThread(r) ? ` · topic ${routeThread(r)}` : ""}`}
          />
        </CardContent>
      </Card>

      {/* ---- Google Sheets ---- */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <CardTitle>Google Sheets sync</CardTitle>
            <Badge variant={data?.sheets.configured ? "default" : "secondary"}>
              {data?.sheets.configured ? "Service account live" : "Not configured"}
            </Badge>
          </div>
          <CardDescription>
            Share your spreadsheet (Editor) with our service account, then paste its link. We append a
            row per order and update the status cell on every change.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <Label>Share the sheet with</Label>
            {data?.sheets.serviceAccountEmail ? (
              <div className="flex items-center gap-2">
                <code className="bg-muted rounded px-2 py-1 text-sm break-all">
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

          <div className="flex flex-col gap-2">
            <Label htmlFor="ss">Spreadsheet link or id</Label>
            <Input
              id="ss"
              value={spreadsheet}
              onChange={(e) => setSpreadsheet(e.target.value)}
              placeholder="https://docs.google.com/spreadsheets/d/…"
            />
            <Label htmlFor="tab">Tab name (optional)</Label>
            <Input id="tab" value={sheetName} onChange={(e) => setSheetName(e.target.value)} placeholder="Orders" />
            <div className="flex gap-2">
              <Button onClick={() => connect.mutate()} disabled={connect.isPending || spreadsheet.trim() === ""}>
                {connect.isPending ? "Connecting…" : "Connect spreadsheet"}
              </Button>
              {(data?.sheets.routes.length ?? 0) > 0 && (
                <Button variant="destructive" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
                  Disconnect
                </Button>
              )}
            </div>
          </div>

          <RouteList
            title="Connected sheets"
            routes={data?.sheets.routes ?? []}
            loading={isLoading}
            emptyHint="No spreadsheet connected yet."
            onDelete={(id) => removeRoute.mutate(id)}
            describe={(r) => `${r.event} → ${String(r.target.spreadsheet_id ?? "?")}`}
          />
        </CardContent>
      </Card>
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
        <ul className="flex flex-col gap-2">
          {routes.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2">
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
