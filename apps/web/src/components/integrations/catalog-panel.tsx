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
  connectCatalog,
  disconnectCatalog,
  getCatalog,
  syncCatalogNow,
  type CatalogConnection,
  type CatalogPlatform,
  type ConnectCatalogInput,
} from "./catalog-api";

const QK = ["catalog"] as const;
type BadgeVariant = NonNullable<BadgeProps["variant"]>;

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

function formatWhen(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

function statusBadge(c: CatalogConnection): { label: string; variant: BadgeVariant } {
  if (c.status === "failed") return { label: "Sync failed", variant: "destructive" };
  if (c.status === "disabled") return { label: "Disabled", variant: "outline" };
  if (!c.lastSyncAt) return { label: "Not synced yet", variant: "secondary" };
  return { label: "Synced", variant: "success" };
}

interface FieldSpec {
  name: string;
  label: string;
  placeholder?: string;
  type?: string;
}

const PLATFORM_META: Record<
  CatalogPlatform,
  { title: string; blurb: string; fields: FieldSpec[] }
> = {
  woocommerce: {
    title: "WooCommerce",
    blurb:
      "Generate a REST API consumer key/secret in WooCommerce → Settings → Advanced → REST API, then paste them with your store URL.",
    fields: [
      { name: "storeUrl", label: "Store URL", placeholder: "https://shop.example.com" },
      { name: "consumerKey", label: "Consumer key", placeholder: "ck_…" },
      { name: "consumerSecret", label: "Consumer secret", placeholder: "cs_…", type: "password" },
    ],
  },
  shopify: {
    title: "Shopify",
    blurb:
      "Create a custom app in your Shopify admin, grant read_products, and paste the Admin API access token with your shop domain.",
    fields: [
      { name: "shop", label: "Shop domain", placeholder: "my-store.myshopify.com" },
      { name: "accessToken", label: "Admin API access token", placeholder: "shpat_…", type: "password" },
    ],
  },
  cscart: {
    title: "CS-Cart",
    blurb:
      "Enable the API for an admin user in CS-Cart, then paste the store URL, that admin's email, and their API key.",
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
    <Card>
      <CardHeader>
        <CardTitle>Product catalog</CardTitle>
        <CardDescription>
          Sync products straight from your store so the agent quotes live prices and stock. One
          store per platform. Nightly syncs catch drift; use “Sync now” for an immediate refresh.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {PLATFORM_ORDER.map((platform) => {
          const meta = PLATFORM_META[platform];
          const conn = connectionFor(platform);
          return (
            <section key={platform} className="flex flex-col gap-3 rounded-lg border p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium">{meta.title}</h3>
                {conn && (
                  <Badge variant={statusBadge(conn).variant}>{statusBadge(conn).label}</Badge>
                )}
              </div>
              <p className="text-muted-foreground text-sm">{meta.blurb}</p>

              {conn ? (
                <div className="flex flex-col gap-3 rounded-md bg-muted/50 p-3 text-sm">
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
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
                    <summary className="cursor-pointer">Update credentials</summary>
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
                </div>
              ) : (
                <ConnectForm
                  platform={platform}
                  fields={meta.fields}
                  pending={connect.isPending}
                  submitLabel="Connect"
                  onSubmit={(values) =>
                    connect.mutate({ platform, ...values } as ConnectCatalogInput)
                  }
                />
              )}
            </section>
          );
        })}
        {isLoading && <p className="text-muted-foreground text-sm">Loading stores…</p>}
      </CardContent>
    </Card>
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
        {pending ? "Saving…" : submitLabel}
      </Button>
    </form>
  );
}
