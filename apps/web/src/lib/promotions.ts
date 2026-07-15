/**
 * Client contract for §6 promotions. Config/applies_to inner keys are
 * camelCase exactly as the §2 engine schemas define them (Plan A canonical);
 * money fields are numeric(12,2) strings; `currency` is REQUIRED on
 * amount-bearing configs (§1) — the dialog stamps the workspace currency.
 */
// Relative import (not "@/lib/api"): the colocated vitest suite runs without
// the "@/" alias, and this module's runtime helpers are exercised there.
import { apiFetch } from "./api";

export type PromotionType =
  | "percent_off"
  | "amount_off"
  | "bxgy"
  | "cart_percent"
  | "cart_amount"
  | "free_shipping";

export const PROMOTION_TYPES: ReadonlyArray<{ value: PromotionType; label: string }> = [
  { value: "percent_off", label: "Percent off products" },
  { value: "amount_off", label: "Amount off products" },
  { value: "bxgy", label: "Buy X get Y" },
  { value: "cart_percent", label: "Percent off the cart" },
  { value: "cart_amount", label: "Amount off the cart" },
  { value: "free_shipping", label: "Free shipping" },
];

export type PromoScope = "all" | "products" | "categories" | "brands";

export type PromotionAppliesTo =
  | { scope: "all" }
  | { scope: "products"; ids: string[] }
  | { scope: "categories"; ids: string[] }
  | { scope: "brands"; ids: string[] };

export interface BxgyConfig {
  buyQty: number;
  buyScope: PromotionAppliesTo;
  getQty: number;
  getScope: PromotionAppliesTo;
  getPercent: number;
}

export type PromotionConfig =
  | { percent: number } // percent_off
  | { amount: string; currency: string } // amount_off
  | BxgyConfig
  | { percent: number; minSubtotal?: string; currency?: string } // cart_percent
  | { amount: string; currency: string; minSubtotal?: string } // cart_amount
  | Record<string, never>; // free_shipping

export interface Promotion {
  id: string;
  name: string;
  code: string | null;
  type: PromotionType;
  config: PromotionConfig;
  appliesTo: PromotionAppliesTo;
  startsAt: string | null;
  endsAt: string | null;
  active: boolean;
  source: string;
}

export interface PromotionInput {
  name: string;
  code?: string | null;
  type: PromotionType;
  config: PromotionConfig;
  appliesTo: PromotionAppliesTo;
  startsAt?: string | null;
  endsAt?: string | null;
  active: boolean;
}

export function listPromotions(): Promise<{ items: Promotion[] }> {
  return apiFetch<{ items: Promotion[] }>("/api/admin/promotions");
}

export function createPromotion(input: PromotionInput): Promise<Promotion> {
  return apiFetch<Promotion>("/api/admin/promotions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function patchPromotion(id: string, input: PromotionInput): Promise<Promotion> {
  return apiFetch<Promotion>(`/api/admin/promotions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deletePromotion(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/promotions/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/** Human summary for the list + the agent-facing tone check. Pure — tested. */
export function promoSummary(type: PromotionType, config: PromotionConfig): string {
  switch (type) {
    case "percent_off": {
      const c = config as { percent: number };
      return `${c.percent}% off`;
    }
    case "amount_off": {
      const c = config as { amount: string; currency: string };
      return `${c.amount} ${c.currency} off each`;
    }
    case "bxgy": {
      const c = config as BxgyConfig;
      return `Buy ${c.buyQty}, get ${c.getQty} at ${c.getPercent}% off`;
    }
    case "cart_percent": {
      const c = config as { percent: number; minSubtotal?: string; currency?: string };
      return c.minSubtotal
        ? `${c.percent}% off the cart over ${c.minSubtotal} ${c.currency ?? ""}`.trim()
        : `${c.percent}% off the cart`;
    }
    case "cart_amount": {
      const c = config as { amount: string; currency: string; minSubtotal?: string };
      return c.minSubtotal
        ? `${c.amount} ${c.currency} off the cart over ${c.minSubtotal} ${c.currency}`
        : `${c.amount} ${c.currency} off the cart`;
    }
    case "free_shipping":
      return "Free shipping";
  }
}

export function promoWindowStatus(
  startsAt: string | null,
  endsAt: string | null,
  now: Date,
): "always" | "scheduled" | "live" | "expired" {
  const start = startsAt ? new Date(startsAt) : null;
  const end = endsAt ? new Date(endsAt) : null;
  if (end && end.getTime() < now.getTime()) return "expired";
  if (start && start.getTime() > now.getTime()) return "scheduled";
  return start || end ? "live" : "always";
}

/** §1: a promo whose ids array emptied (category/brand delete) is deactivated and must be SURFACED. */
export function appliesToNothing(promotion: Promotion): boolean {
  return promotion.appliesTo.scope !== "all" && promotion.appliesTo.ids.length === 0;
}
