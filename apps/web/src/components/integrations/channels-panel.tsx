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
import { Badge, type BadgeProps } from "@/components/ui/badge";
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

type BadgeVariant = NonNullable<BadgeProps["variant"]>;

function statusBadge(c: ChannelConnection): { label: string; variant: BadgeVariant } {
  switch (c.status) {
    case "active":
      return { label: "Live", variant: "success" };
    case "pending_review":
      return { label: "Pending Meta review", variant: "secondary" };
    case "failed":
      return { label: "Failed", variant: "destructive" };
    default:
      return { label: "Disabled", variant: "outline" };
  }
}

interface FieldSpec {
  name: string;
  label: string;
  placeholder?: string;
  type?: string;
}

const PLATFORM_META: Record<
  ChannelPlatform,
  { title: string; blurb: string; fields: FieldSpec[]; dormant: boolean; refLabel: string }
> = {
  telegram: {
    title: "Telegram",
    blurb:
      "Create a bot with @BotFather and paste its token. We verify it, encrypt it, and point the webhook at your workspace — a 5-minute, fully-branded setup.",
    fields: [{ name: "botToken", label: "Bot token", placeholder: "123456:ABC-DEF…" }],
    dormant: false,
    refLabel: "bot",
  },
  whatsapp: {
    title: "WhatsApp Business",
    blurb:
      "Connect your own number via Meta's WhatsApp Business Cloud API (access token + phone number id). Stored encrypted; goes live once Meta App Review clears.",
    fields: [
      { name: "accessToken", label: "Access token", placeholder: "EAA…", type: "password" },
      { name: "phoneNumberId", label: "Phone number id", placeholder: "1234567890" },
    ],
    dormant: true,
    refLabel: "number",
  },
  messenger: {
    title: "Facebook Messenger",
    blurb:
      "One Meta app powers Messenger and Instagram DMs. Full page-selection OAuth arrives with Meta App Review; until then paste a Page id + Page access token.",
    fields: [
      { name: "pageId", label: "Page id", placeholder: "1029384756" },
      { name: "pageAccessToken", label: "Page access token", placeholder: "EAA…", type: "password" },
    ],
    dormant: true,
    refLabel: "page",
  },
  instagram: {
    title: "Instagram DM",
    blurb:
      "Instagram Professional DMs through the same Meta app. Paste the Page access token plus the connected Instagram account id. Live after Meta App Review.",
    fields: [
      { name: "igId", label: "Instagram account id", placeholder: "17841400000000000" },
      { name: "pageId", label: "Linked Page id", placeholder: "1029384756" },
      { name: "pageAccessToken", label: "Page access token", placeholder: "EAA…", type: "password" },
    ],
    dormant: true,
    refLabel: "account",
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

  return (
    <Card>
      <CardHeader>
        <CardTitle>Customer channels</CardTitle>
        <CardDescription>
          Let customers reach your AI agent where they already are. Every channel runs on the same
          agent as the website widget. Credentials are encrypted at rest and never shown again.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {PLATFORM_ORDER.map((platform) => {
          const meta = PLATFORM_META[platform];
          const connections = byPlatform(platform);
          return (
            <section key={platform} className="flex flex-col gap-3 rounded-lg border p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium">{meta.title}</h3>
                {meta.dormant && <Badge variant="secondary">Pending Meta review</Badge>}
              </div>
              <p className="text-muted-foreground text-sm">{meta.blurb}</p>

              {connections.length > 0 && (
                <ul className="flex flex-col gap-2">
                  {connections.map((c) => {
                    const badge = statusBadge(c);
                    return (
                      <li
                        key={c.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/50 p-2"
                      >
                        <span className="font-mono text-xs break-all">
                          {meta.refLabel}: {c.externalRef ?? "—"}
                        </span>
                        <div className="flex items-center gap-2">
                          <Badge variant={badge.variant}>{badge.label}</Badge>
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
                onSubmit={(values) =>
                  connect.mutate({ platform, ...values } as ConnectChannelInput)
                }
              />
            </section>
          );
        })}
        {isLoading && <p className="text-muted-foreground text-sm">Loading channels…</p>}
      </CardContent>
    </Card>
  );
}

function ConnectForm({
  platform,
  fields,
  pending,
  onSubmit,
}: {
  platform: ChannelPlatform;
  fields: FieldSpec[];
  pending: boolean;
  onSubmit: (values: Record<string, string>) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const complete = fields.every((f) => (values[f.name] ?? "").trim() !== "");

  return (
    <form
      className="flex flex-col gap-3 border-t pt-3"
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
        {pending ? "Connecting…" : "Connect"}
      </Button>
    </form>
  );
}
