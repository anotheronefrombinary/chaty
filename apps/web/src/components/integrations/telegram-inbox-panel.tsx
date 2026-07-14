"use client";

/**
 * Telegram inbox — the group-pool operator surface (SPEC §11.1 group-inbox
 * extension / §15.2). The merchant adds the tenant bot to one or more Telegram
 * supergroups (as admin, Manage Topics on); each customer conversation becomes a
 * forum topic, and the groups picked here share the topic-capacity load. This is
 * the UI over /api/admin/integrations/telegram-groups* — server-side ownership,
 * scoping and live-state refresh are the API/core layers' job. No secrets here:
 * rows carry only public group metadata.
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  IntegrationRow,
  IntegrationSection,
  type StatusTone,
} from "./integration-row";
import {
  detectTelegramGroups,
  getTelegramGroups,
  setTelegramPool,
  type TelegramGroup,
} from "./telegram-groups-api";

const QK = ["telegram-groups"] as const;
const nf = new Intl.NumberFormat("en-US");

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

/** A group is poolable only when the bot can actually open forum topics in it. */
function isReady(g: TelegramGroup): boolean {
  return g.isForum && g.botIsAdmin && g.canManageTopics;
}

/** First two letters/digits of the title, uppercased; "TG" when there are none. */
function monogram(title: string | null): string {
  const letters = (title ?? "").replace(/[^\p{L}\p{N}]/gu, "");
  return (letters.slice(0, 2) || "TG").toUpperCase();
}

/** Row status chip — precedence: undetected → not-admin → forum → manage-topics. */
function groupStatus(g: TelegramGroup): { tone: StatusTone; label: string } {
  if (g.detectedAt === null) return { tone: "off", label: "New" };
  if (!g.botIsAdmin) return { tone: "bad", label: "Not admin" };
  if (!g.isForum) return { tone: "wait", label: "Topics off" };
  if (!g.canManageTopics) return { tone: "wait", label: "Needs Manage Topics" };
  return { tone: "live", label: "Ready" };
}

/** Compact subtitle: capacity use + pool role (mono numbers live in the body). */
function metaLine(g: TelegramGroup): string {
  const topics = `${nf.format(g.topicCount)} / ${nf.format(g.topicCapacity)} topics`;
  if (!g.inPool) return topics;
  return `${topics} · ${g.position === 0 ? "primary" : `overflow #${g.position + 1}`}`;
}

function StateLine({ ok, label }: { ok: boolean; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn("font-mono", ok ? "text-success" : "text-destructive")}
        aria-hidden="true"
      >
        {ok ? "✓" : "✗"}
      </span>
      <span className={ok ? undefined : "text-muted-foreground"}>{label}</span>
      <span className="sr-only">{ok ? "yes" : "no"}</span>
    </div>
  );
}

export function TelegramInboxPanel() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: QK, queryFn: getTelegramGroups });
  const [notConnected, setNotConnected] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const groups = data?.groups ?? [];

  // Reset local pool selection to server truth whenever the list changes
  // (initial load, after a Detect, after a Save). Local toggles don't refetch,
  // so in-flight edits are preserved until the next server round-trip.
  useEffect(() => {
    const next = new Set<string>();
    for (const g of data?.groups ?? []) if (g.inPool) next.add(g.id);
    setSelected(next);
  }, [data]);

  const detect = useMutation({
    mutationFn: detectTelegramGroups,
    onSuccess: (r) => {
      setNotConnected(false);
      qc.setQueryData(QK, r);
      toast.success(`Detected ${r.groups.length} group${r.groups.length === 1 ? "" : "s"}.`);
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === "telegram_not_connected") {
        setNotConnected(true);
        return;
      }
      toast.error(errMessage(e));
    },
  });

  // Selected ids in list (pool-first) order — this is the pool ordering we save.
  const orderedSelected = useMemo(
    () => groups.filter((g) => selected.has(g.id)).map((g) => g.id),
    [groups, selected],
  );

  const save = useMutation({
    mutationFn: () => setTelegramPool(orderedSelected),
    onSuccess: () => {
      toast.success("Pool saved.");
      void qc.invalidateQueries({ queryKey: QK });
    },
    onError: (e) => toast.error(errMessage(e)),
  });

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const renderRow = (g: TelegramGroup) => {
    const ready = isReady(g);
    const name = (g.title ?? "").trim() || g.chatId;
    const cbId = `tg-pool-${g.id}`;
    return (
      <IntegrationRow
        key={g.id}
        monogram={monogram(g.title)}
        name={name}
        meta={metaLine(g)}
        status={groupStatus(g)}
        quiet={g.detectedAt === null}
      >
        <dl className="flex flex-col gap-1 text-sm">
          <StateLine ok={g.botIsAdmin} label="Bot is an administrator" />
          <StateLine ok={g.isForum} label="Topics (forum) enabled" />
          <StateLine ok={g.canManageTopics} label="Manage Topics right" />
        </dl>

        <p className="text-muted-foreground text-xs">
          Chat id <span className="font-mono break-all">{g.chatId}</span>
          {g.ordersTopicId !== null ? (
            <>
              {" · Orders topic "}
              <span className="font-mono">{g.ordersTopicId}</span>
            </>
          ) : null}
        </p>

        <label
          htmlFor={cbId}
          className={cn(
            "flex w-fit items-center gap-2 text-sm",
            ready || selected.has(g.id)
              ? "cursor-pointer"
              : "text-muted-foreground cursor-not-allowed",
          )}
        >
          <input
            id={cbId}
            type="checkbox"
            className="size-4 accent-brand"
            checked={selected.has(g.id)}
            // Ready groups can be added; a group already in the pool can always
            // be removed even if it later goes not-Ready (no stuck selection).
            disabled={!ready && !selected.has(g.id)}
            onChange={(e) => toggle(g.id, e.target.checked)}
          />
          Include in the pool
        </label>
        {!ready ? (
          <p className="text-muted-foreground text-xs">
            Only <span className="text-success">Ready</span> groups can join the pool.
          </p>
        ) : null}
      </IntegrationRow>
    );
  };

  return (
    <IntegrationSection
      title="Telegram inbox"
      intro="Add your bot to a Telegram supergroup as an admin with Manage Topics on, then Detect and pick your groups. Each customer chat becomes a topic; when you save, two standing topics — Orders (order alerts) and AI Agent Helpcenter (the agent asks your team when it's stuck) — are created in your primary group."
    >
      <div className="flex flex-col gap-2 border-b border-border px-1 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            onClick={() => detect.mutate()}
            disabled={detect.isPending}
          >
            {detect.isPending ? "Detecting…" : "Detect groups"}
          </Button>
          <span className="text-muted-foreground text-xs">
            Re-reads each group&rsquo;s live state from Telegram.
          </span>
        </div>
        {notConnected ? (
          <p className="text-warning text-sm">Connect your Telegram bot above first.</p>
        ) : null}
      </div>

      {isLoading ? (
        <p className="text-muted-foreground px-1 py-4 text-sm">Loading groups…</p>
      ) : groups.length === 0 ? (
        <p className="text-muted-foreground px-1 py-4 text-sm">
          No groups yet — add your bot to a supergroup, then Detect.
        </p>
      ) : (
        <>
          {groups.map(renderRow)}
          <div className="flex flex-wrap items-center justify-between gap-3 px-1 pt-4">
            <span className="text-muted-foreground text-xs">
              <span className="font-mono">{orderedSelected.length}</span> group
              {orderedSelected.length === 1 ? "" : "s"} in the pool
            </span>
            <Button variant="brand" onClick={() => save.mutate()} disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save pool"}
            </Button>
          </div>
        </>
      )}
    </IntegrationSection>
  );
}
