"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, Truck } from "lucide-react";
import { toast } from "sonner";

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
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  deleteBusinessFact,
  listBusinessFacts,
  putBusinessFact,
  type BusinessFact,
  type DeliveryZone,
} from "@/components/agent-settings/api";

const FEE_RE = /^\d{1,10}(\.\d{1,2})?$/;

function factMap(facts: BusinessFact[]): Record<string, unknown> {
  const m: Record<string, unknown> = {};
  for (const f of facts) m[f.key] = f.value;
  return m;
}
function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
function asZones(v: unknown): DeliveryZone[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((z) => {
    if (z === null || typeof z !== "object") return [];
    const r = z as Record<string, unknown>;
    return [
      {
        zone: asString(r["zone"]),
        fee: asString(r["fee"]),
        days: asString(r["days"]),
        aliases: asStringList(r["aliases"]),
      },
    ];
  });
}
function splitList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(",")) {
    const v = piece.trim();
    if (v !== "" && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      out.push(v);
    }
  }
  return out;
}

export function BusinessFactsCard({ canEdit }: { canEdit: boolean }) {
  const query = useQuery({ queryKey: ["business-facts"], queryFn: listBusinessFacts });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Business facts</CardTitle>
        <CardDescription>
          Hours, address, phone, payment, and delivery zones. Your agent answers these
          from here verbatim — never from guesswork — and computes delivery fees from
          the zones below (§16.1).
        </CardDescription>
      </CardHeader>
      <CardContent>
        {query.isPending ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : query.isError ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-destructive">
              {query.error instanceof Error ? query.error.message : "Failed to load facts"}
            </p>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        ) : (
          <FactsForm
            key={query.dataUpdatedAt}
            facts={query.data ?? []}
            canEdit={canEdit}
          />
        )}
      </CardContent>
    </Card>
  );
}

function FactsForm({ facts, canEdit }: { facts: BusinessFact[]; canEdit: boolean }) {
  const qc = useQueryClient();
  const map = React.useMemo(() => factMap(facts), [facts]);

  const [workingHours, setWorkingHours] = React.useState(() => asString(map["working_hours"]));
  const [address, setAddress] = React.useState(() => asString(map["address"]));
  const [phone, setPhone] = React.useState(() => asString(map["phone"]));
  const [paymentMethods, setPaymentMethods] = React.useState(() =>
    asStringList(map["payment_methods"]).join(", "),
  );
  const [zones, setZones] = React.useState<DeliveryZone[]>(() => asZones(map["delivery_zones"]));
  const [zoneError, setZoneError] = React.useState<string | null>(null);

  const customKeys = React.useMemo(
    () => facts.filter((f) => f.key.startsWith("custom:")).map((f) => f.key),
    [facts],
  );

  const invalidate = () => qc.invalidateQueries({ queryKey: ["business-facts"] });

  const basics = useMutation({
    mutationFn: async () => {
      const ops: Promise<unknown>[] = [];
      const setOrDelete = (key: string, value: string) =>
        value.trim() === ""
          ? deleteBusinessFact(key)
          : putBusinessFact(key, value.trim());
      ops.push(setOrDelete("working_hours", workingHours));
      ops.push(setOrDelete("address", address));
      ops.push(setOrDelete("phone", phone));
      const pm = splitList(paymentMethods);
      ops.push(pm.length > 0 ? putBusinessFact("payment_methods", pm) : deleteBusinessFact("payment_methods"));
      await Promise.all(ops);
    },
    onSuccess: async () => {
      toast.success("Business facts saved");
      await invalidate();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save"),
  });

  const saveZones = useMutation({
    mutationFn: async () => {
      const cleaned = zones.map((z) => ({
        zone: z.zone.trim(),
        fee: z.fee.trim(),
        days: z.days.trim(),
        ...(z.aliases && z.aliases.length > 0
          ? { aliases: z.aliases.map((a) => a.trim()).filter((a) => a !== "") }
          : {}),
      }));
      await putBusinessFact("delivery_zones", cleaned);
    },
    onSuccess: async () => {
      toast.success("Delivery zones saved");
      await invalidate();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save zones"),
  });

  function submitZones() {
    setZoneError(null);
    for (const z of zones) {
      if (z.zone.trim() === "" || z.days.trim() === "") {
        setZoneError("Every zone needs a name and a delivery time.");
        return;
      }
      if (!FEE_RE.test(z.fee.trim())) {
        setZoneError(`Fee for "${z.zone || "a zone"}" must be a number like 5 or 4.50.`);
        return;
      }
    }
    saveZones.mutate();
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Basics */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="bf-hours">Working hours</Label>
          <Input
            id="bf-hours"
            value={workingHours}
            onChange={(e) => setWorkingHours(e.target.value)}
            placeholder="Mon–Fri 9:00–18:00"
            disabled={!canEdit}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="bf-phone">Phone</Label>
          <Input
            id="bf-phone"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+995 555 12 34 56"
            disabled={!canEdit}
          />
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor="bf-address">Address</Label>
          <Input
            id="bf-address"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="12 Rustaveli Ave, Tbilisi"
            disabled={!canEdit}
          />
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <Label htmlFor="bf-payments">Payment methods</Label>
          <Input
            id="bf-payments"
            value={paymentMethods}
            onChange={(e) => setPaymentMethods(e.target.value)}
            placeholder="Cash, Visa, Mastercard"
            disabled={!canEdit}
          />
          <p className="text-xs text-muted-foreground">Comma-separated.</p>
        </div>
      </div>
      {canEdit ? (
        <div>
          <Button onClick={() => basics.mutate()} disabled={basics.isPending}>
            {basics.isPending ? "Saving…" : "Save basics"}
          </Button>
        </div>
      ) : null}

      {/* Delivery zones */}
      <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Truck className="size-4 text-muted-foreground" aria-hidden />
            <p className="text-sm font-medium">Delivery zones</p>
          </div>
          {canEdit ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                setZones((prev) => [...prev, { zone: "", fee: "", days: "", aliases: [] }])
              }
            >
              <Plus aria-hidden />
              Add zone
            </Button>
          ) : null}
        </div>

        {zones.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No zones yet. Add one so the agent can quote a delivery fee.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {zones.map((zone, index) => (
              <div
                key={index}
                className="grid grid-cols-1 gap-2 rounded-md border border-border p-2.5 sm:grid-cols-[1.4fr_0.8fr_0.9fr_1.4fr_auto]"
              >
                <Input
                  aria-label={`Zone ${index + 1} name`}
                  value={zone.zone}
                  onChange={(e) =>
                    setZones((prev) => prev.map((z, i) => (i === index ? { ...z, zone: e.target.value } : z)))
                  }
                  placeholder="City center"
                  disabled={!canEdit}
                />
                <Input
                  aria-label={`Zone ${index + 1} fee`}
                  inputMode="decimal"
                  value={zone.fee}
                  onChange={(e) =>
                    setZones((prev) => prev.map((z, i) => (i === index ? { ...z, fee: e.target.value } : z)))
                  }
                  placeholder="5.00"
                  disabled={!canEdit}
                />
                <Input
                  aria-label={`Zone ${index + 1} days`}
                  value={zone.days}
                  onChange={(e) =>
                    setZones((prev) => prev.map((z, i) => (i === index ? { ...z, days: e.target.value } : z)))
                  }
                  placeholder="1–2 days"
                  disabled={!canEdit}
                />
                <Input
                  aria-label={`Zone ${index + 1} aliases`}
                  value={(zone.aliases ?? []).join(", ")}
                  onChange={(e) =>
                    setZones((prev) =>
                      prev.map((z, i) => (i === index ? { ...z, aliases: splitList(e.target.value) } : z)),
                    )
                  }
                  placeholder="downtown, centre"
                  disabled={!canEdit}
                />
                {canEdit ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove zone ${index + 1}`}
                    onClick={() => setZones((prev) => prev.filter((_, i) => i !== index))}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                ) : null}
              </div>
            ))}
            <p className="text-xs text-muted-foreground">
              Fee is in your workspace currency. Aliases (comma-separated) are extra names
              a customer might use for the zone.
            </p>
          </div>
        )}

        {zoneError ? (
          <p role="alert" className="text-xs text-destructive">
            {zoneError}
          </p>
        ) : null}
        {canEdit ? (
          <div>
            <Button variant="secondary" onClick={submitZones} disabled={saveZones.isPending}>
              {saveZones.isPending ? "Saving…" : "Save delivery zones"}
            </Button>
          </div>
        ) : null}
      </div>

      {/* Custom facts */}
      <CustomFacts
        keys={customKeys}
        values={map}
        canEdit={canEdit}
        onChanged={invalidate}
      />
    </div>
  );
}

function CustomFacts({
  keys,
  values,
  canEdit,
  onChanged,
}: {
  keys: string[];
  values: Record<string, unknown>;
  canEdit: boolean;
  onChanged: () => Promise<void>;
}) {
  const [newKey, setNewKey] = React.useState("");
  const [newValue, setNewValue] = React.useState("");
  const [edited, setEdited] = React.useState<Record<string, string>>({});

  const save = useMutation({
    mutationFn: (vars: { key: string; value: string }) =>
      putBusinessFact(vars.key, vars.value),
    onSuccess: async () => {
      toast.success("Saved");
      await onChanged();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not save"),
  });
  const remove = useMutation({
    mutationFn: (key: string) => deleteBusinessFact(key),
    onSuccess: async () => {
      toast.success("Removed");
      await onChanged();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Could not remove"),
  });

  function addCustom() {
    const slug = newKey.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (slug === "") {
      toast.error("Give the fact a short name.");
      return;
    }
    if (newValue.trim() === "") {
      toast.error("Give the fact an answer.");
      return;
    }
    save.mutate(
      { key: `custom:${slug}`, value: newValue.trim() },
      {
        onSuccess: () => {
          setNewKey("");
          setNewValue("");
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <p className="text-sm font-medium">Custom facts</p>
      <p className="-mt-1.5 text-xs text-muted-foreground">
        Anything else your agent should answer verbatim (e.g. parking, gift wrapping).
      </p>

      {keys.length > 0 ? (
        <div className="flex flex-col gap-3">
          {keys.map((key) => {
            const label = key.slice("custom:".length);
            const current = edited[key] ?? asString(values[key]);
            return (
              <div key={key} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label className="font-mono text-xs">{label}</Label>
                  {canEdit ? (
                    <button
                      type="button"
                      onClick={() => remove.mutate(key)}
                      className="text-xs text-destructive underline-offset-2 hover:underline"
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
                <Textarea
                  rows={2}
                  value={current}
                  onChange={(e) => setEdited((prev) => ({ ...prev, [key]: e.target.value }))}
                  disabled={!canEdit}
                />
                {canEdit ? (
                  <div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => save.mutate({ key, value: current.trim() })}
                      disabled={save.isPending || current.trim() === ""}
                    >
                      Save
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {canEdit ? (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,12rem)_1fr]">
            <Input
              aria-label="New custom fact name"
              value={newKey}
              onChange={(e) => setNewKey(e.target.value)}
              placeholder="parking"
            />
            <Input
              aria-label="New custom fact answer"
              value={newValue}
              onChange={(e) => setNewValue(e.target.value)}
              placeholder="Free parking behind the store."
            />
          </div>
          <div>
            <Button variant="outline" size="sm" onClick={addCustom} disabled={save.isPending}>
              <Plus aria-hidden />
              Add custom fact
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
