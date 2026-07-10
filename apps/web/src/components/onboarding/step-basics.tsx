"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Globe } from "lucide-react";
import { toast } from "sonner";

import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { createDocument } from "@/lib/documents";
import { CURRENCIES } from "@/lib/format";
import { saveBusinessBasics } from "./api";
import { StepCard, StepFooter, type StepProps } from "./step-shared";

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function StepBasics({ tenant, onContinue, onBack }: StepProps) {
  const queryClient = useQueryClient();
  const settings = (tenant.settings ?? {}) as Record<string, unknown>;

  const [name, setName] = React.useState(tenant.name ?? "");
  const [currency, setCurrency] = React.useState(
    typeof settings.currency === "string" ? settings.currency : "GEL",
  );
  const [url, setUrl] = React.useState("");
  const [saving, setSaving] = React.useState(false);

  const urlInvalid = url.trim() !== "" && !isValidHttpUrl(url.trim());
  const canContinue = name.trim() !== "" && !urlInvalid;

  async function handleContinue() {
    if (!canContinue || saving) return;
    setSaving(true);
    try {
      const nameChanged = name.trim() !== (tenant.name ?? "");
      const currencyChanged =
        currency !== (typeof settings.currency === "string" ? settings.currency : "");
      if (nameChanged || currencyChanged) {
        await saveBusinessBasics({
          ...(nameChanged ? { name: name.trim() } : {}),
          ...(currencyChanged ? { currency } : {}),
        });
        await queryClient.invalidateQueries({ queryKey: ["tenant"] });
      }

      if (url.trim() !== "") {
        await createDocument({ type: "url", sourceUrl: url.trim() });
        await queryClient.invalidateQueries({ queryKey: ["documents"] });
        toast.success("Crawl started — we'll read your site in the background");
      }
      onContinue();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Couldn't save — try again",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <StepCard
      title="Tell us about your business"
      description="Your agent quotes prices in your currency and reads your website to learn what you sell."
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <FormField label="Business name" htmlFor="ob-name">
          <Input
            id="ob-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Acme Shoes"
            autoComplete="organization"
          />
        </FormField>
        <FormField label="Default currency" htmlFor="ob-currency">
          <Select
            id="ob-currency"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
          >
            {CURRENCIES.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </Select>
        </FormField>
      </div>

      <FormField
        label="Website URL"
        htmlFor="ob-url"
        hint="We crawl up to 50 pages (sitemap first) so your agent can answer from your real content. No site? Leave this blank — we'll set you up by interview instead."
        {...(urlInvalid
          ? { error: "Enter a full http(s) address, e.g. https://myshop.ge" }
          : {})}
      >
        <div className="relative">
          <Globe
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            id="ob-url"
            type="url"
            inputMode="url"
            className="pl-8"
            placeholder="https://myshop.ge"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </div>
      </FormField>

      <StepFooter
        onBack={onBack}
        onPrimary={handleContinue}
        primaryDisabled={!canContinue}
        primaryLoading={saving}
        primaryLabel={url.trim() !== "" ? "Start crawl & continue" : "Continue"}
      />
    </StepCard>
  );
}
