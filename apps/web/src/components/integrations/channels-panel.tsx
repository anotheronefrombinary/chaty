"use client";

/**
 * Customer channels (SPEC §11.1 / §15.2): connect a Telegram customer bot (LIVE
 * — paste the BotFather token) and the Meta-family channels (WhatsApp, Messenger,
 * Instagram) which ship DORMANT behind Meta App Review. Server-side enforcement
 * (encryption, tenant scoping, masking) is the API layer's job; this is the
 * operator UI over it. No credential ever comes back from the server.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api";
import {
  IntegrationRow,
  IntegrationSection,
  RowGroupLabel,
  StatusChip,
  type StatusTone,
} from "./integration-row";
import {
  connectChannel,
  disconnectChannel,
  getChannels,
  type ChannelConnection,
  type ChannelPlatform,
  type ConnectChannelInput,
} from "./channels-api";

const QK = ["channels"] as const;

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

/** Per-connection status → chip tone (the small chip inside an expanded row). */
function connStatus(c: ChannelConnection): { tone: StatusTone; label: string } {
  switch (c.status) {
    case "active":
      return { tone: "live", label: "Live" };
    case "pending_review":
      return { tone: "wait", label: "Pending review" };
    case "failed":
      return { tone: "bad", label: "Failed" };
    default:
      return { tone: "off", label: "Disabled" };
  }
}

/** Row-level status from a platform's connections (+ whether it's dormant). */
function rowStatus(
  connections: ChannelConnection[],
  dormant: boolean,
): { tone: StatusTone; label: string } {
  if (connections.some((c) => c.status === "active")) return { tone: "live", label: "Live" };
  if (connections.some((c) => c.status === "failed")) return { tone: "bad", label: "Failed" };
  if (dormant || connections.some((c) => c.status === "pending_review"))
    return { tone: "wait", label: "Pending review" };
  return { tone: "off", label: "Not connected" };
}

interface FieldSpec {
  name: string;
  label: string;
  placeholder?: string;
  type?: string;
}

interface PlatformMeta {
  monogram: string;
  title: string;
  meta: string;
  hint: string;
  refLabel: string;
  fields: FieldSpec[];
  dormant: boolean;
}

const PLATFORM_META: Record<ChannelPlatform, PlatformMeta> = {
  telegram: {
    monogram: "TG",
    title: "Telegram",
    meta: "Paste a BotFather token — live in ~5 min",
    hint: "Create a bot with @BotFather, then paste its token. We verify, encrypt, and point the webhook at your workspace.",
    refLabel: "bot",
    fields: [{ name: "botToken", label: "Bot token", placeholder: "123456:ABC-DEF…" }],
    dormant: false,
  },
  whatsapp: {
    monogram: "WA",
    title: "WhatsApp Business",
    meta: "Cloud API — your own number",
    hint: "Stored encrypted now; goes live once Meta App Review clears. Access token + phone number id.",
    refLabel: "number",
    fields: [
      { name: "accessToken", label: "Access token", placeholder: "EAA…", type: "password" },
      { name: "phoneNumberId", label: "Phone number id", placeholder: "1234567890" },
    ],
    dormant: true,
  },
  messenger: {
    monogram: "MS",
    title: "Facebook Messenger",
    meta: "Page id + Page access token",
    hint: "Same Meta app as Instagram. Paste a Page id and Page access token; live after review.",
    refLabel: "page",
    fields: [
      { name: "pageId", label: "Page id", placeholder: "1029384756" },
      { name: "pageAccessToken", label: "Page access token", placeholder: "EAA…", type: "password" },
    ],
    dormant: true,
  },
  instagram: {
    monogram: "IG",
    title: "Instagram DM",
    meta: "Professional DMs via the Meta app",
    hint: "Instagram account id + linked Page access token; live after review.",
    refLabel: "account",
    fields: [
      { name: "igId", label: "Instagram account id", placeholder: "17841400000000000" },
      { name: "pageId", label: "Linked Page id", placeholder: "1029384756" },
      { name: "pageAccessToken", label: "Page access token", placeholder: "EAA…", type: "password" },
    ],
    dormant: true,
  },
};

const PLATFORM_ORDER: ChannelPlatform[] = ["telegram", "whatsapp", "messenger", "instagram"];

export function ChannelsPanel() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: QK, queryFn: getChannels });
  const invalidate = () => qc.invalidateQueries({ queryKey: QK });

  const connect = useMutation({
    mutationFn: (input: ConnectChannelInput) => connectChannel(input),
    onSuccess: () => {
      toast.success("Channel connected.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const disconnect = useMutation({
    mutationFn: disconnectChannel,
    onSuccess: () => {
      toast.success("Channel disconnected.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });

  const byPlatform = (p: ChannelPlatform): ChannelConnection[] =>
    (data?.items ?? []).filter((c) => c.platform === p && c.status !== "disabled");

  const renderRow = (platform: ChannelPlatform) => {
    const meta = PLATFORM_META[platform];
    const connections = byPlatform(platform);
    return (
      <IntegrationRow
        key={platform}
        monogram={meta.monogram}
        name={meta.title}
        meta={meta.meta}
        status={rowStatus(connections, meta.dormant)}
        quiet={meta.dormant}
      >
        <p className="text-muted-foreground text-sm">{meta.hint}</p>

        {connections.length > 0 && (
          <ul className="flex flex-col gap-2">
            {connections.map((c) => {
              const st = connStatus(c);
              return (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground font-mono text-xs break-all">
                    {meta.refLabel}: {c.externalRef ?? "—"}
                  </span>
                  <div className="flex items-center gap-2">
                    <StatusChip tone={st.tone} label={st.label} />
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => disconnect.mutate(c.id)}
                      disabled={disconnect.isPending}
                    >
                      Disconnect
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <ConnectForm
          platform={platform}
          fields={meta.fields}
          pending={connect.isPending}
          submitLabel={meta.dormant ? "Save for review" : "Connect"}
          onSubmit={(values) => connect.mutate({ platform, ...values } as ConnectChannelInput)}
        />
      </IntegrationRow>
    );
  };

  return (
    <IntegrationSection
      title="Channels"
      intro="Your agent answers on every channel with the same grounded brain as the website widget. Credentials are encrypted at rest and never shown again."
    >
      {renderRow("telegram")}
      <RowGroupLabel>Meta channels — one app, available after Meta review</RowGroupLabel>
      {PLATFORM_ORDER.filter((p) => PLATFORM_META[p].dormant).map(renderRow)}
      {isLoading && <p className="text-muted-foreground px-1 py-3 text-sm">Loading channels…</p>}
    </IntegrationSection>
  );
}

function ConnectForm({
  platform,
  fields,
  pending,
  submitLabel,
  onSubmit,
}: {
  platform: ChannelPlatform;
  fields: FieldSpec[];
  pending: boolean;
  submitLabel: string;
  onSubmit: (values: Record<string, string>) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const complete = fields.every((f) => (values[f.name] ?? "").trim() !== "");

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!complete) return;
        onSubmit(values);
        setValues({});
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.name} className="flex flex-col gap-1">
            <Label htmlFor={`${platform}-${f.name}`}>{f.label}</Label>
            <Input
              id={`${platform}-${f.name}`}
              type={f.type ?? "text"}
              placeholder={f.placeholder}
              autoComplete="off"
              value={values[f.name] ?? ""}
              onChange={(e) => setValues((s) => ({ ...s, [f.name]: e.target.value }))}
            />
          </div>
        ))}
      </div>
      <Button type="submit" className="w-fit" disabled={pending || !complete}>
        {pending ? "Connecting…" : submitLabel}
      </Button>
    </form>
  );
}
