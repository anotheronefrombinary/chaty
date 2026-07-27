"use client";

/**
 * Customer channels (SPEC §11.1 / §15.2, SP1 connect design). Telegram: paste a
 * BotFather token (LIVE). WhatsApp / Messenger / Instagram: Meta Embedded
 * Signup — the JS SDK returns a short-lived code (+ WA waba_id/phone_number_id)
 * which we POST to /api/admin/channels/meta/connect; the server exchanges it
 * for long-lived tokens and subscribes the app to webhooks. The FB.login popup
 * itself is only exercisable in a real browser against the founder's Meta app
 * (dev mode) — validated manually, not by this file's automated tests.
 */
import { useCallback, useEffect, useRef, useState } from "react";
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
  connectMeta,
  disconnectChannel,
  getChannels,
  type ChannelConnection,
  type ChannelPlatform,
  type ConnectChannelInput,
  type ConnectMetaInput,
  type MetaPlatformGroup,
} from "./channels-api";

const QK = ["channels"] as const;

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

/** Per-connection status → chip tone. C9: the vocabulary is active | pending_review | needs_reauth | disabled | failed — never a bare "pending". */
function connStatus(c: ChannelConnection): { tone: StatusTone; label: string } {
  switch (c.status) {
    case "active":
      return { tone: "live", label: "Live" };
    case "pending_review":
      return { tone: "wait", label: "Pending review" };
    case "needs_reauth":
      return { tone: "bad", label: "Needs reconnect" };
    case "failed":
      return { tone: "bad", label: "Failed" };
    default:
      return { tone: "off", label: "Disabled" };
  }
}

/** Row-level status rolled up from a platform's connections. */
function rowStatus(connections: ChannelConnection[]): { tone: StatusTone; label: string } {
  if (connections.some((c) => c.status === "active")) return { tone: "live", label: "Live" };
  if (connections.some((c) => c.status === "needs_reauth"))
    return { tone: "bad", label: "Needs reconnect" };
  if (connections.some((c) => c.status === "failed")) return { tone: "bad", label: "Failed" };
  if (connections.some((c) => c.status === "pending_review")) return { tone: "wait", label: "Pending" };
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
  /** Telegram only — the manual paste form. */
  fields?: FieldSpec[];
  /** Meta-family only — the Embedded-Signup launch button label + group. */
  cta?: string;
  signupGroup?: MetaPlatformGroup;
}

const PLATFORM_META: Record<ChannelPlatform, PlatformMeta> = {
  telegram: {
    monogram: "TG",
    title: "Telegram",
    meta: "Paste a BotFather token — live in ~5 min",
    hint: "Create a bot with @BotFather, then paste its token. We verify, encrypt, and point the webhook at your workspace.",
    refLabel: "bot",
    fields: [{ name: "botToken", label: "Bot token", placeholder: "123456:ABC-DEF…" }],
  },
  whatsapp: {
    monogram: "WA",
    title: "WhatsApp Business",
    meta: "Cloud API — connect via Meta Embedded Signup",
    hint: "Connect your WhatsApp Business number through Meta's signup flow. We never see your password — only a short-lived code we exchange server-side.",
    refLabel: "number",
    cta: "Connect WhatsApp",
    signupGroup: "whatsapp",
  },
  messenger: {
    monogram: "MS",
    title: "Facebook Messenger",
    meta: "Same Facebook Login as Instagram",
    hint: "Connect a Facebook Page through Meta's Embedded Signup. We subscribe your Page to messaging webhooks automatically.",
    refLabel: "page",
    cta: "Connect via Facebook",
    signupGroup: "meta",
  },
  instagram: {
    monogram: "IG",
    title: "Instagram DM",
    meta: "Same Facebook Login as Messenger",
    hint: "Connecting a Page above also links its Instagram professional account here, if one is attached.",
    refLabel: "account",
    cta: "Connect via Facebook",
    signupGroup: "meta",
  },
};

const META_FAMILY: ChannelPlatform[] = ["whatsapp", "messenger", "instagram"];

// ---------------------------------------------------------------------------
// Build-time config gates (whole-branch review items 4/5). NEXT_PUBLIC_* vars
// are INLINED AT `next build` — referenced directly (not through a dynamic
// key) so Next's static replacement can find them, mirroring loadMetaSdk's
// own process.env.NEXT_PUBLIC_META_APP_ID reference below.
// ---------------------------------------------------------------------------

/** Item 4: unset in prod today (same as the live .env) → every Meta-family CTA renders disabled with a hint instead of launching FB.init({appId:""}). */
const META_APP_ID = (process.env.NEXT_PUBLIC_META_APP_ID ?? "").trim();
const META_CONFIGURED = META_APP_ID !== "";

/** Item 5: mirrors @chaty/core's isWhatsAppChannelEnabled (same accepted values) — the CTA only advertises WhatsApp when the SERVER-side inbound gate is also armed, so signup never outruns the adapter registration. Does NOT change WHATSAPP_CHANNEL_ENABLED itself (server-side gating is untouched). */
function isWhatsAppEnabledPublic(): boolean {
  const v = process.env.NEXT_PUBLIC_WHATSAPP_CHANNEL_ENABLED?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}
const WHATSAPP_CONFIGURED = isWhatsAppEnabledPublic();

/** Returns a short, user-facing reason the connect CTA is disabled, or null when it's usable. Telegram never needs the Meta SDK, so it's always null. */
function connectDisabledReason(platform: ChannelPlatform): string | null {
  if (platform === "telegram") return null;
  if (platform === "whatsapp" && !WHATSAPP_CONFIGURED) {
    return "WhatsApp connect isn't available yet — check back soon.";
  }
  if (!META_CONFIGURED) {
    return "Meta connect isn't configured yet — contact support.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Meta JS SDK loader + Embedded Signup launch (SP1 design §4/§8).
// ---------------------------------------------------------------------------

interface FacebookLoginResponse {
  status: string;
  authResponse?: { code?: string } | null;
}

interface FacebookSdk {
  init: (opts: { appId: string; version: string; xfbml?: boolean }) => void;
  login: (
    callback: (response: FacebookLoginResponse) => void,
    options: Record<string, unknown>,
  ) => void;
}

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

let metaSdkPromise: Promise<void> | null = null;

/** Loads + inits the Meta JS SDK exactly once per page. appId/version are the
 * PUBLIC founder config (NEXT_PUBLIC_META_*, set alongside the server-only
 * META_APP_SECRET) — the app secret never reaches the browser (SP1 §7). */
function loadMetaSdk(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("no window"));
  if (window.FB) return Promise.resolve();
  if (metaSdkPromise) return metaSdkPromise;
  metaSdkPromise = new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB?.init({
        appId: process.env.NEXT_PUBLIC_META_APP_ID ?? "",
        version: process.env.NEXT_PUBLIC_META_GRAPH_VERSION ?? "v21.0",
        xfbml: false,
      });
      resolve();
    };
    if (document.getElementById("facebook-jssdk")) return;
    const script = document.createElement("script");
    script.id = "facebook-jssdk";
    script.src = "https://connect.facebook.net/en_US/sdk.js";
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    // No `integrity` (SRI) attribute: deliberate, not an oversight. Meta
    // serves this URL unversioned and rewrites its contents server-side
    // without notice (Meta's own Embedded-Signup docs load it the same
    // unpinned way) — a hardcoded SRI hash would hard-break every tenant's
    // connect flow on Meta's next silent update, for a script this code
    // never trusts with a secret (the app secret stays server-side; this
    // SDK only ever hands back a short-lived `code`, exchanged over HTTPS to
    // graph.facebook.com by Meta's own client code).
    script.onerror = () => reject(new Error("Failed to load the Meta SDK."));
    document.body.appendChild(script);
  });
  return metaSdkPromise;
}

/** WA Embedded Signup posts session info via window `message` (SDK-documented),
 * separate from FB.login's `code` callback — captured into a ref so the login
 * callback can pair the two when it fires. */
function useWhatsAppSignupSession() {
  const sessionRef = useRef<{ wabaId: string; phoneNumberId: string } | null>(null);
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.origin !== "https://www.facebook.com") return;
      try {
        const data = JSON.parse(event.data as string) as {
          type?: string;
          event?: string;
          data?: { waba_id?: string; phone_number_id?: string };
        };
        if (data.type === "WA_EMBEDDED_SIGNUP" && data.event === "FINISH" && data.data) {
          const { waba_id, phone_number_id } = data.data;
          if (waba_id && phone_number_id) {
            sessionRef.current = { wabaId: waba_id, phoneNumberId: phone_number_id };
          }
        }
      } catch {
        // not our message — ignore
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  return sessionRef;
}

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
  const connectMetaMut = useMutation({
    mutationFn: (input: ConnectMetaInput) => connectMeta(input),
    onSuccess: () => {
      toast.success("Meta connection complete.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });

  const waSession = useWhatsAppSignupSession();

  const launchMetaSignup = useCallback(async () => {
    try {
      await loadMetaSdk();
    } catch {
      toast.error("Could not load the Meta SDK.");
      return;
    }
    window.FB?.login(
      (response) => {
        const code = response.authResponse?.code;
        if (!code) return; // popup closed / cancelled — no toast
        connectMetaMut.mutate({ platformGroup: "meta", code });
      },
      {
        config_id: process.env.NEXT_PUBLIC_META_LOGIN_CONFIG_ID,
        response_type: "code",
        override_default_response_type: true,
      },
    );
  }, [connectMetaMut]);

  const launchWhatsAppSignup = useCallback(async () => {
    try {
      await loadMetaSdk();
    } catch {
      toast.error("Could not load the Meta SDK.");
      return;
    }
    window.FB?.login(
      (response) => {
        const code = response.authResponse?.code;
        const session = waSession.current;
        if (!code || !session) {
          toast.error("WhatsApp signup did not complete — try again.");
          return;
        }
        connectMetaMut.mutate({
          platformGroup: "whatsapp",
          code,
          wabaId: session.wabaId,
          phoneNumberId: session.phoneNumberId,
        });
      },
      {
        config_id: process.env.NEXT_PUBLIC_META_WHATSAPP_CONFIG_ID,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {}, featureType: "", sessionInfoVersion: "3" },
      },
    );
  }, [waSession, connectMetaMut]);

  const launchSignup = (group: MetaPlatformGroup | undefined) =>
    group === "whatsapp" ? launchWhatsAppSignup() : launchMetaSignup();

  const byPlatform = (p: ChannelPlatform): ChannelConnection[] =>
    (data?.items ?? []).filter((c) => c.platform === p && c.status !== "disabled");

  const renderRow = (platform: ChannelPlatform) => {
    const meta = PLATFORM_META[platform];
    const connections = byPlatform(platform);
    // Items 4/5: null when the CTA is usable; otherwise a short user-facing
    // reason it's disabled (missing NEXT_PUBLIC_META_APP_ID, or WhatsApp not
    // yet armed server-side).
    const disabledReason = connectDisabledReason(platform);
    return (
      <IntegrationRow
        key={platform}
        monogram={meta.monogram}
        name={meta.title}
        meta={meta.meta}
        status={rowStatus(connections)}
      >
        <p className="text-muted-foreground text-sm">{meta.hint}</p>
        {disabledReason && <p className="text-warning text-sm">{disabledReason}</p>}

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
                    {c.status === "needs_reauth" && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void launchSignup(meta.signupGroup)}
                        disabled={connectMetaMut.isPending || disabledReason !== null}
                      >
                        Reconnect
                      </Button>
                    )}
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

        {platform === "telegram" ? (
          <ConnectForm
            platform={platform}
            fields={meta.fields ?? []}
            pending={connect.isPending}
            submitLabel="Connect"
            onSubmit={(values) => connect.mutate({ platform, ...values } as ConnectChannelInput)}
          />
        ) : (
          <Button
            size="sm"
            className="w-fit"
            onClick={() => void launchSignup(meta.signupGroup)}
            disabled={connectMetaMut.isPending || disabledReason !== null}
          >
            {connectMetaMut.isPending ? "Connecting…" : meta.cta}
          </Button>
        )}
      </IntegrationRow>
    );
  };

  return (
    <IntegrationSection
      title="Channels"
      intro="Your agent answers on every channel with the same grounded brain as the website widget. Credentials are encrypted at rest and never shown again."
    >
      {renderRow("telegram")}
      <RowGroupLabel>Meta channels — one Facebook app powers WhatsApp, Messenger &amp; Instagram</RowGroupLabel>
      {META_FAMILY.map(renderRow)}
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
