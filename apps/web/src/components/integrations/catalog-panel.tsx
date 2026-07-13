"use client";

/**
 * Product catalog sync (SPEC §11.2 / §15.2): connect a store (WooCommerce →
 * Shopify → CS-Cart), sync on demand, and see per-connection sync status. ONE
 * store per platform (a reconnect updates the single connection). Credentials are
 * encrypted server-side and never returned — only a masked, secret-free hint.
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
  connectCatalog,
  disconnectCatalog,
  getCatalog,
  syncCatalogNow,
  type CatalogConnection,
  type CatalogPlatform,
  type ConnectCatalogInput,
} from "./catalog-api";

const QK = ["catalog"] as const;

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

function formatWhen(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

function rowStatus(conn: CatalogConnection | undefined): { tone: StatusTone; label: string } {
  if (!conn) return { tone: "off", label: "Not connected" };
  if (conn.status === "failed") return { tone: "bad", label: "Sync failed" };
  if (conn.status === "disabled") return { tone: "off", label: "Disabled" };
  if (!conn.lastSyncAt) return { tone: "wait", label: "Not synced yet" };
  return { tone: "live", label: "Synced" };
}

interface FieldSpec {
  name: string;
  label: string;
  placeholder?: string;
  type?: string;
}

const PLATFORM_META: Record<
  CatalogPlatform,
  { monogram: string; title: string; meta: string; hint: string; fields: FieldSpec[] }
> = {
  woocommerce: {
    monogram: "Wo",
    title: "WooCommerce",
    meta: "REST API key + secret",
    hint: "Generate a REST API consumer key/secret in WooCommerce → Settings → Advanced → REST API, then paste them with your store URL.",
    fields: [
      { name: "storeUrl", label: "Store URL", placeholder: "https://shop.example.com" },
      { name: "consumerKey", label: "Consumer key", placeholder: "ck_…" },
      { name: "consumerSecret", label: "Consumer secret", placeholder: "cs_…", type: "password" },
    ],
  },
  shopify: {
    monogram: "Sh",
    title: "Shopify",
    meta: "Custom app · read_products",
    hint: "Create a custom app in your Shopify admin, grant read_products, and paste the Admin API access token with your shop domain.",
    fields: [
      { name: "shop", label: "Shop domain", placeholder: "my-store.myshopify.com" },
      { name: "accessToken", label: "Admin API access token", placeholder: "shpat_…", type: "password" },
    ],
  },
  cscart: {
    monogram: "CS",
    title: "CS-Cart",
    meta: "Admin API key",
    hint: "Enable the API for an admin user in CS-Cart, then paste the store URL, that admin's email, and their API key.",
    fields: [
      { name: "storeUrl", label: "Store URL", placeholder: "https://shop.example.com" },
      { name: "adminEmail", label: "Admin email", placeholder: "admin@example.com" },
      { name: "apiKey", label: "API key", placeholder: "…", type: "password" },
    ],
  },
};

const PLATFORM_ORDER: CatalogPlatform[] = ["woocommerce", "shopify", "cscart"];

export function CatalogPanel() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: QK, queryFn: getCatalog });
  const invalidate = () => qc.invalidateQueries({ queryKey: QK });

  const connect = useMutation({
    mutationFn: (input: ConnectCatalogInput) => connectCatalog(input),
    onSuccess: () => {
      toast.success("Store connected.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const disconnect = useMutation({
    mutationFn: disconnectCatalog,
    onSuccess: () => {
      toast.success("Store disconnected.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const sync = useMutation({
    mutationFn: syncCatalogNow,
    onSuccess: () => {
      toast.success("Sync queued — products refresh in the background.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });

  const connectionFor = (p: CatalogPlatform): CatalogConnection | undefined =>
    (data?.items ?? []).find((c) => c.platform === p);

  return (
    <IntegrationSection
      title="Catalog"
      intro="Sync products from your store so the agent quotes live prices and stock. One store per platform; nightly syncs catch drift, or refresh on demand."
    >
      {PLATFORM_ORDER.map((platform) => {
        const meta = PLATFORM_META[platform];
        const conn = connectionFor(platform);
        return (
          <IntegrationRow
            key={platform}
            monogram={meta.monogram}
            name={meta.title}
            meta={conn?.lastSyncAt ? `Synced ${formatWhen(conn.lastSyncAt)}` : meta.meta}
            status={rowStatus(conn)}
          >
            {conn ? (
              <>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  {Object.entries(conn.credentialHint).map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-muted-foreground">{k}</dt>
                      <dd className="font-mono break-all">{v || "—"}</dd>
                    </div>
                  ))}
                  <dt className="text-muted-foreground">last sync</dt>
                  <dd>{formatWhen(conn.lastSyncAt)}</dd>
                  <dt className="text-muted-foreground">currency</dt>
                  <dd>{conn.currency ?? "—"}</dd>
                </dl>
                {conn.status === "failed" && (
                  <p className="text-destructive text-xs">
                    The last sync failed — the catalog was left untouched (wipeout guard). Check the
                    credentials and store, then Sync now.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => sync.mutate(conn.id)} disabled={sync.isPending}>
                    {sync.isPending ? "Queuing…" : "Sync now"}
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => disconnect.mutate(conn.id)}
                    disabled={disconnect.isPending}
                  >
                    Disconnect
                  </Button>
                </div>
                <details className="text-muted-foreground text-xs">
                  <summary className="w-fit cursor-pointer">Update credentials</summary>
                  <div className="pt-3">
                    <ConnectForm
                      platform={platform}
                      fields={meta.fields}
                      pending={connect.isPending}
                      submitLabel="Update"
                      onSubmit={(values) =>
                        connect.mutate({ platform, ...values } as ConnectCatalogInput)
                      }
                    />
                  </div>
                </details>
              </>
            ) : (
              <>
                <p className="text-muted-foreground text-sm">{meta.hint}</p>
                <ConnectForm
                  platform={platform}
                  fields={meta.fields}
                  pending={connect.isPending}
                  submitLabel="Connect"
                  onSubmit={(values) =>
                    connect.mutate({ platform, ...values } as ConnectCatalogInput)
                  }
                />
              </>
            )}
          </IntegrationRow>
        );
      })}
      {isLoading && <p className="text-muted-foreground px-1 py-3 text-sm">Loading stores…</p>}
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
  platform: CatalogPlatform;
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
        {pending ? "Saving…" : submitLabel}
      </Button>
    </form>
  );
}
