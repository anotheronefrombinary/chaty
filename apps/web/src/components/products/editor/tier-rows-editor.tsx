"use client";

import { Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { EditorTierRow } from "./form-model";

interface TierRowsEditorProps {
  rows: EditorTierRow[];
  onChange: (rows: EditorTierRow[]) => void;
  /** Currency code, display-only next to unit price (stamped server-side, §1). */
  currency?: string;
  idPrefix: string;
}

/**
 * Quantity-price tiers editor (§7 Pricing). min_qty ≥ 1 — a qty-1 tier is
 * legal (CS-Cart emits them; §1 CHECK). The service stamps tier currency from
 * the variant, so rows are {minQty, unitPrice} only.
 */
export function TierRowsEditor({ rows, onChange, currency, idPrefix }: TierRowsEditorProps) {
  function set(index: number, patch: Partial<EditorTierRow>) {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium">Quantity pricing</p>
        <Button
          variant="outline"
          size="sm"
          disabled={rows.length >= 20}
          onClick={() => onChange([...rows, { minQty: "", unitPrice: "" }])}
        >
          <Plus aria-hidden />
          Add tier
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Optional volume discounts — “from N units, each costs X”. The agent
          quotes the matching tier automatically.
        </p>
      ) : (
        rows.map((row, index) => (
          <div key={index} className="flex items-center gap-2">
            <label htmlFor={`${idPrefix}-minqty-${index}`} className="text-xs text-muted-foreground">
              From
            </label>
            <Input
              id={`${idPrefix}-minqty-${index}`}
              inputMode="numeric"
              placeholder="5"
              className="h-8 w-20 tabular-nums"
              value={row.minQty}
              onChange={(e) => set(index, { minQty: e.target.value })}
            />
            <label htmlFor={`${idPrefix}-unit-${index}`} className="text-xs text-muted-foreground">
              units, each
            </label>
            <Input
              id={`${idPrefix}-unit-${index}`}
              inputMode="decimal"
              placeholder="45.00"
              className="h-8 w-28 tabular-nums"
              value={row.unitPrice}
              onChange={(e) => set(index, { unitPrice: e.target.value })}
            />
            {currency && <span className="text-xs text-muted-foreground">{currency}</span>}
            <Button
              variant="ghost"
              size="icon"
              className="ml-auto h-7 w-7 text-destructive"
              aria-label={`Remove tier ${index + 1}`}
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
            >
              <Trash2 aria-hidden />
            </Button>
          </div>
        ))
      )}
    </div>
  );
}
