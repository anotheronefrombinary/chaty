"use client";

import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { BusinessFactsCard } from "@/components/agent-settings/business-facts-card";
import { FormField } from "@/components/form-field";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { ApiError } from "@/lib/api";
import { getTenant } from "@/lib/tenant";
import { saveAgentSettings } from "@/components/agent-settings/api";

const schema = z.object({
  about: z.string().max(2000, { error: "Keep this under 2000 characters" }),
  tone: z.string().max(2000, { error: "Keep this under 2000 characters" }),
  welcomeMessage: z.string().max(1000, { error: "Keep this under 1000 characters" }),
  suggestedQuestions: z.string().max(2000),
  allowedDomains: z.string().max(2000),
  aiDisclosure: z.boolean(),
});
type FormValues = z.infer<typeof schema>;

const EMPTY: FormValues = {
  about: "",
  tone: "",
  welcomeMessage: "",
  suggestedQuestions: "",
  allowedDomains: "",
  aiDisclosure: true,
};

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
function toFormValues(settings: Record<string, unknown> | null | undefined): FormValues {
  if (!settings) return EMPTY;
  return {
    about: asString(settings["about"]),
    tone: asString(settings["tone"]),
    welcomeMessage: asString(settings["welcome_message"]),
    suggestedQuestions: asStringList(settings["suggested_questions"]).join("\n"),
    allowedDomains: asStringList(settings["allowed_domains"]).join("\n"),
    aiDisclosure:
      typeof settings["ai_disclosure"] === "boolean" ? settings["ai_disclosure"] : true,
  };
}
function splitLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}
function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
}

export function AgentSettingsClient() {
  const qc = useQueryClient();
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant });

  const {
    register,
    handleSubmit,
    reset,
    setError,
    watch,
    formState: { errors, isDirty },
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: EMPTY,
  });

  const role = tenantQuery.data?.role;
  const isOwner = role === "owner";

  // Hydrate the form from the tenant's saved settings ONCE (a later background
  // refetch must not clobber in-progress edits; saves re-sync via reset below).
  const hydrated = React.useRef(false);
  React.useEffect(() => {
    const settings = tenantQuery.data?.tenant.settings;
    if (hydrated.current || !settings) return;
    hydrated.current = true;
    reset(toFormValues(settings));
  }, [tenantQuery.data, reset]);

  const mutation = useMutation({
    mutationFn: (values: FormValues) =>
      saveAgentSettings({
        about: values.about.trim(),
        tone: values.tone.trim(),
        welcome_message: values.welcomeMessage.trim(),
        suggested_questions: splitLines(values.suggestedQuestions).slice(0, 6),
        allowed_domains: splitLines(values.allowedDomains).slice(0, 20).map(normalizeDomain),
        ai_disclosure: values.aiDisclosure,
      }),
    onSuccess: async (data) => {
      toast.success("Agent settings saved");
      qc.setQueryData(["tenant"], data);
      // Re-sync the form to the saved values (clears isDirty).
      reset(toFormValues(data.tenant.settings));
      await qc.invalidateQueries({ queryKey: ["tenant"] });
    },
    onError: (error) => {
      // §16.3: the linter refused an instruction that contradicts the platform
      // constitution — surface the reason inline on the persona field.
      if (error instanceof ApiError && error.code === "instruction_rejected") {
        setError("tone", { type: "server", message: error.message });
        toast.error("That instruction was rejected — see the note under Persona & tone.");
        return;
      }
      toast.error(error instanceof Error ? error.message : "Could not save settings");
    },
  });

  if (tenantQuery.isPending) {
    return (
      <div className="flex flex-col gap-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Agent settings</h1>
          <p className="mt-1 text-sm text-muted-foreground">How your agent sounds and what it knows.</p>
        </div>
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const aiDisclosure = watch("aiDisclosure");

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Agent settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Shape how your agent talks and behaves. Your instructions can never override the
          platform&apos;s safety rules — contradicting ones are rejected on save.
        </p>
      </div>

      {!isOwner ? (
        <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
          Only the workspace owner can change agent settings. These fields are read-only for you.
        </p>
      ) : null}

      <form onSubmit={handleSubmit((values) => mutation.mutate(values))} noValidate>
        <fieldset disabled={!isOwner} className="flex flex-col gap-6">
          {/* Persona & voice */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Persona &amp; voice</CardTitle>
              <CardDescription>
                Identity and tone only. The agent still takes every price, stock level, and
                policy from your catalog, knowledge, and business facts.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <FormField
                label="About your business"
                htmlFor="as-about"
                error={errors.about?.message}
                hint="Short description the agent uses as context (not a source of facts)."
              >
                <Textarea
                  id="as-about"
                  rows={3}
                  placeholder="We're a family-run shoe store in Tbilisi specializing in leather footwear."
                  aria-invalid={!!errors.about}
                  {...register("about")}
                />
              </FormField>

              <FormField
                label="Persona & tone"
                htmlFor="as-tone"
                error={errors.tone?.message}
                hint="e.g. “Warm and concise; address customers by first name.” Instructions that contradict the safety rules are refused."
              >
                <Textarea
                  id="as-tone"
                  rows={3}
                  placeholder="Friendly and concise."
                  aria-invalid={!!errors.tone}
                  {...register("tone")}
                />
              </FormField>

              <FormField
                label="Welcome message"
                htmlFor="as-welcome"
                error={errors.welcomeMessage?.message}
                hint="The first thing customers see when they open the chat."
              >
                <Textarea
                  id="as-welcome"
                  rows={2}
                  placeholder="Hi! Ask me about our products, delivery, or opening hours."
                  aria-invalid={!!errors.welcomeMessage}
                  {...register("welcomeMessage")}
                />
              </FormField>

              <FormField
                label="Suggested questions"
                htmlFor="as-suggested"
                error={errors.suggestedQuestions?.message}
                hint="One per line, up to 6. Shown as starter chips in the widget."
              >
                <Textarea
                  id="as-suggested"
                  rows={3}
                  placeholder={"Do you deliver to my area?\nWhat are your opening hours?\nDo you take card?"}
                  {...register("suggestedQuestions")}
                />
              </FormField>
            </CardContent>
          </Card>

          {/* Widget & safety */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Widget &amp; safety</CardTitle>
              <CardDescription>Where the widget may run, and transparency.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <FormField
                label="Allowed domains"
                htmlFor="as-domains"
                error={errors.allowedDomains?.message}
                hint="One per line, e.g. shop.example.com. The widget is refused on other sites, and the agent only links to these domains."
              >
                <Textarea
                  id="as-domains"
                  rows={3}
                  placeholder={"shop.example.com\nwww.example.com"}
                  {...register("allowedDomains")}
                />
              </FormField>

              <label className="flex items-start gap-3 rounded-md border border-border p-3">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-primary"
                  {...register("aiDisclosure")}
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium">Show AI disclosure</span>
                  <span className="text-xs text-muted-foreground">
                    Display “You’re chatting with an AI assistant” in the widget. On by default —
                    aligns with transparency rules and builds trust.
                    {aiDisclosure ? "" : " Currently off."}
                  </span>
                </span>
              </label>
            </CardContent>
          </Card>

          {isOwner ? (
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={mutation.isPending || !isDirty}>
                {mutation.isPending ? "Saving…" : "Save agent settings"}
              </Button>
              {isDirty ? (
                <span className="text-xs text-muted-foreground">You have unsaved changes.</span>
              ) : null}
            </div>
          ) : null}
        </fieldset>
      </form>

      {/* Business facts (§16.1) — its own query + per-section mutations, so it
          lives OUTSIDE the persona form (its <Input>s must not Enter-submit it). */}
      <BusinessFactsCard canEdit={isOwner} />
    </div>
  );
}
