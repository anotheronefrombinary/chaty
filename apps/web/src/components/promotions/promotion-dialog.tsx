"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { isoFromLocalInput, localInputFromIso } from "@/lib/format";
import { getTenant } from "@/lib/tenant";
import {
  createPromotion,
  patchPromotion,
  PROMOTION_TYPES,
  type BxgyConfig,
  type Promotion,
  type PromotionAppliesTo,
  type PromotionConfig,
  type PromotionInput,
  type PromotionType,
} from "@/lib/promotions";
import { ScopePicker } from "./scope-picker";

const PRICE_RE = /^\d{1,10}(\.\d{1,2})?$/;
const PERCENT_RE = /^\d{1,3}(\.\d{1,2})?$/;

interface DraftState {
  name: string;
  code: string;
  type: PromotionType;
  active: boolean;
  startsAt: string; // datetime-local
  endsAt: string;
  appliesTo: PromotionAppliesTo;
  // flat config fields (interpreted per type)
  percent: string;
  amount: string;
  minSubtotal: string;
  buyQty: string;
  getQty: string;
  getPercent: string;
  buyScope: PromotionAppliesTo;
  getScope: PromotionAppliesTo;
}

function draftFrom(promotion: Promotion | null): DraftState {
  const cfg = (promotion?.config ?? {}) as Record<string, unknown>;
  return {
    name: promotion?.name ?? "",
    code: promotion?.code ?? "",
    type: promotion?.type ?? "percent_off",
    active: promotion?.active ?? true,
    startsAt: localInputFromIso(promotion?.startsAt ?? null),
    endsAt: localInputFromIso(promotion?.endsAt ?? null),
    appliesTo: promotion?.appliesTo ?? { scope: "all" },
    percent: cfg["percent"] != null ? String(cfg["percent"]) : "",
    amount: typeof cfg["amount"] === "string" ? cfg["amount"] : "",
    minSubtotal: typeof cfg["minSubtotal"] === "string" ? cfg["minSubtotal"] : "",
    buyQty: cfg["buyQty"] != null ? String(cfg["buyQty"]) : "2",
    getQty: cfg["getQty"] != null ? String(cfg["getQty"]) : "1",
    getPercent: cfg["getPercent"] != null ? String(cfg["getPercent"]) : "100",
    buyScope: (cfg["buyScope"] as PromotionAppliesTo) ?? { scope: "all" },
    getScope: (cfg["getScope"] as PromotionAppliesTo) ?? { scope: "all" },
  };
}

/** Validate + assemble config per type; returns an error string or the input. */
function buildInput(draft: DraftState, currency: string): PromotionInput | string {
  if (draft.name.trim() === "") return "Enter a promotion name";
  const percent = () => {
    if (!PERCENT_RE.test(draft.percent)) return null;
    const n = Number.parseFloat(draft.percent);
    return n > 0 && n <= 100 ? n : null;
  };
  let config: PromotionConfig;
  switch (draft.type) {
    case "percent_off": {
      const p = percent();
      if (p === null) return "Percent must be between 0.01 and 100";
      config = { percent: p };
      break;
    }
    case "amount_off": {
      if (!PRICE_RE.test(draft.amount)) return "Enter an amount like 5.00";
      config = { amount: draft.amount, currency };
      break;
    }
    case "bxgy": {
      const buyQty = Number.parseInt(draft.buyQty, 10);
      const getQty = Number.parseInt(draft.getQty, 10);
      const getPercent = Number.parseInt(draft.getPercent, 10);
      if (!(buyQty >= 1)) return "Buy quantity must be ≥ 1";
      if (!(getQty >= 1)) return "Get quantity must be ≥ 1";
      if (!(getPercent >= 1 && getPercent <= 100)) return "Get % must be 1–100";
      config = {
        buyQty,
        buyScope: draft.buyScope,
        getQty,
        getScope: draft.getScope,
        getPercent,
      } satisfies BxgyConfig;
      break;
    }
    case "cart_percent": {
      const p = percent();
      if (p === null) return "Percent must be between 0.01 and 100";
      if (draft.minSubtotal !== "" && !PRICE_RE.test(draft.minSubtotal))
        return "Minimum subtotal must look like 100.00";
      config =
        draft.minSubtotal === ""
          ? { percent: p }
          : { percent: p, minSubtotal: draft.minSubtotal, currency };
      break;
    }
    case "cart_amount": {
      if (!PRICE_RE.test(draft.amount)) return "Enter an amount like 15.00";
      if (draft.minSubtotal !== "" && !PRICE_RE.test(draft.minSubtotal))
        return "Minimum subtotal must look like 100.00";
      config = {
        amount: draft.amount,
        currency,
        ...(draft.minSubtotal === "" ? {} : { minSubtotal: draft.minSubtotal }),
      };
      break;
    }
    case "free_shipping":
      config = {};
      break;
  }
  if (draft.appliesTo.scope !== "all" && draft.appliesTo.ids.length === 0)
    return "Pick at least one item for the applies-to scope (or use All products)";
  const startsAt = isoFromLocalInput(draft.startsAt);
  const endsAt = isoFromLocalInput(draft.endsAt);
  if (startsAt && endsAt && endsAt < startsAt) return "The window ends before it starts";
  return {
    name: draft.name.trim(),
    code: draft.code.trim() === "" ? null : draft.code.trim().toUpperCase(),
    type: draft.type,
    config,
    appliesTo: draft.appliesTo,
    startsAt,
    endsAt,
    active: draft.active,
  };
}

interface PromotionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null = create. */
  promotion: Promotion | null;
}

export function PromotionDialog({ open, onOpenChange, promotion }: PromotionDialogProps) {
  const queryClient = useQueryClient();
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant, staleTime: 60_000 });
  const currency =
    (tenantQuery.data?.tenant.settings["currency"] as string | undefined) ?? "GEL";

  const [draft, setDraft] = React.useState<DraftState>(draftFrom(null));
  const [productNames, setProductNames] = React.useState<Map<string, string>>(new Map());
  React.useEffect(() => {
    if (open) setDraft(draftFrom(promotion));
  }, [open, promotion]);

  const mutation = useMutation({
    mutationFn: (input: PromotionInput) =>
      promotion ? patchPromotion(promotion.id, input) : createPromotion(input),
    onSuccess: async () => {
      toast.success(promotion ? "Promotion saved" : "Promotion created");
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["promotions"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save promotion");
    },
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const built = buildInput(draft, currency);
    if (typeof built === "string") {
      toast.error(built);
      return;
    }
    mutation.mutate(built);
  }
  function set<K extends keyof DraftState>(key: K, value: DraftState[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }
  function noteName(id: string, name: string) {
    setProductNames((m) => new Map(m).set(id, name));
  }

  const showsAmount = draft.type === "amount_off" || draft.type === "cart_amount";
  const showsPercent = draft.type === "percent_off" || draft.type === "cart_percent";
  const showsMinSubtotal = draft.type === "cart_percent" || draft.type === "cart_amount";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{promotion ? "Edit promotion" : "New promotion"}</DialogTitle>
          <DialogDescription>
            Your agent only ever cites promotions stored here — it can never
            invent a discount.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto pr-1 pb-1">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-name">Name</Label>
              <Input
                id="promo-name"
                value={draft.name}
                maxLength={200}
                placeholder="Summer sale"
                onChange={(e) => set("name", e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-type">Type</Label>
              <Select
                id="promo-type"
                value={draft.type}
                onChange={(e) => set("type", e.target.value as PromotionType)}
              >
                {PROMOTION_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {/* Per-type config */}
          {showsPercent && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-percent">Percent off</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="promo-percent"
                  inputMode="decimal"
                  className="w-28 tabular-nums"
                  placeholder="20"
                  value={draft.percent}
                  onChange={(e) => set("percent", e.target.value)}
                />
                <span className="text-sm text-muted-foreground">%</span>
              </div>
            </div>
          )}
          {showsAmount && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-amount">Amount off</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="promo-amount"
                  inputMode="decimal"
                  className="w-32 tabular-nums"
                  placeholder="5.00"
                  value={draft.amount}
                  onChange={(e) => set("amount", e.target.value)}
                />
                <span className="text-sm text-muted-foreground">{currency}</span>
              </div>
            </div>
          )}
          {showsMinSubtotal && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-minsub">Minimum cart subtotal (optional)</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="promo-minsub"
                  inputMode="decimal"
                  className="w-32 tabular-nums"
                  placeholder="100.00"
                  value={draft.minSubtotal}
                  onChange={(e) => set("minSubtotal", e.target.value)}
                />
                <span className="text-sm text-muted-foreground">{currency}</span>
              </div>
            </div>
          )}
          {draft.type === "bxgy" && (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-3 gap-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="promo-buyqty">Buy qty</Label>
                  <Input
                    id="promo-buyqty"
                    inputMode="numeric"
                    className="tabular-nums"
                    value={draft.buyQty}
                    onChange={(e) => set("buyQty", e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="promo-getqty">Get qty</Label>
                  <Input
                    id="promo-getqty"
                    inputMode="numeric"
                    className="tabular-nums"
                    value={draft.getQty}
                    onChange={(e) => set("getQty", e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="promo-getpct">Get % off (1–100)</Label>
                  <Input
                    id="promo-getpct"
                    inputMode="numeric"
                    className="tabular-nums"
                    value={draft.getPercent}
                    onChange={(e) => set("getPercent", e.target.value)}
                  />
                </div>
              </div>
              <ScopePicker
                label="Buy items must match"
                value={draft.buyScope}
                onChange={(v) => set("buyScope", v)}
                productNames={productNames}
                onProductName={noteName}
                idPrefix="buy"
              />
              <ScopePicker
                label="Get items must match"
                value={draft.getScope}
                onChange={(v) => set("getScope", v)}
                productNames={productNames}
                onProductName={noteName}
                idPrefix="get"
              />
              <p className="text-xs text-muted-foreground">
                The discount only applies to items already in the order — the
                agent may offer the eligible item, never add it silently.
              </p>
            </div>
          )}
          {draft.type === "free_shipping" && (
            <p className="text-sm text-muted-foreground">
              Surfaced by the agent as stored information. Delivery-fee quotes
              from your zones are unchanged in v1.3 — the agent presents the
              promotion, it doesn't zero out a fee.
            </p>
          )}

          {draft.type !== "bxgy" && (
            <ScopePicker
              label="Applies to"
              value={draft.appliesTo}
              onChange={(v) => set("appliesTo", v)}
              productNames={productNames}
              onProductName={noteName}
              idPrefix="applies"
            />
          )}
          {draft.type === "bxgy" && (
            <ScopePicker
              label="Applies to (candidate promotions filter)"
              value={draft.appliesTo}
              onChange={(v) => set("appliesTo", v)}
              productNames={productNames}
              onProductName={noteName}
              idPrefix="applies"
            />
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-start">Starts</Label>
              <Input
                id="promo-start"
                type="datetime-local"
                value={draft.startsAt}
                onChange={(e) => set("startsAt", e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-end">Ends</Label>
              <Input
                id="promo-end"
                type="datetime-local"
                value={draft.endsAt}
                onChange={(e) => set("endsAt", e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-code">Coupon code (optional)</Label>
              <Input
                id="promo-code"
                value={draft.code}
                maxLength={64}
                placeholder="SUMMER20"
                className="uppercase"
                onChange={(e) => set("code", e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                With a code, the promotion only applies when the customer
                provides it. The agent can say a code exists but never reveals
                it.
              </p>
            </div>
            <label className="flex items-center gap-2 self-end pb-2 text-sm">
              <Checkbox
                checked={draft.active}
                onChange={(e) => set("active", e.target.checked)}
              />
              Active
            </label>
          </div>

          <DialogFooter className="mt-2">
            <Button
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={mutation.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? "Saving…" : promotion ? "Save changes" : "Create promotion"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
