"use client";

import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Mail } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import {
  getWidgetSettings,
  saveWidgetSettings,
  type WidgetSettingsResponse,
} from "@/components/settings/api";
import { CopyField } from "@/components/settings/copy-field";
import { WidgetPreview } from "@/components/settings/widget-preview";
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
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { getTenant } from "@/lib/tenant";

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const schema = z.object({
  brandColor: z.string().trim().regex(HEX, { error: "Use a hex color like #4f46e5" }),
  launcherPosition: z.enum(["bottom-right", "bottom-left"]),
  disclosureText: z.string().trim().max(200, { error: "Keep this under 200 characters" }),
});
type FormValues = z.infer<typeof schema>;

const FALLBACK: FormValues = {
  brandColor: "#4f46e5",
  launcherPosition: "bottom-right",
  disclosureText: "You're chatting with an AI assistant.",
};

/** Expand #rgb → #rrggbb so <input type="color"> always gets a 6-digit value. */
function expandHex(value: string): string {
  const v = value.trim();
  if (!HEX.test(v)) return "#4f46e5";
  const body = v.slice(1);
  return body.length === 3
    ? `#${body.split("").map((c) => c + c).join("")}`
    : `#${body}`;
}

export function WidgetAppearanceEditor() {
  const qc = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: ["widget-settings"],
    queryFn: getWidgetSettings,
  });
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant });
  const isOwner = tenantQuery.data?.role === "owner";

  const {
    register,
    handleSubmit,
    reset,
    watch,
    setValue,
    formState: { errors, isDirty },
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: FALLBACK,
  });

  const hydrated = React.useRef(false);
  React.useEffect(() => {
    const widget = settingsQuery.data?.widget;
    if (hydrated.current || !widget) return;
    hydrated.current = true;
    reset({
      brandColor: widget.brandColor,
      launcherPosition: widget.launcherPosition,
      disclosureText: widget.disclosureText,
    });
  }, [settingsQuery.data, reset]);

  const mutation = useMutation({
    mutationFn: (values: FormValues) =>
      saveWidgetSettings({
        brand_color: values.brandColor.trim().toLowerCase(),
        launcher_position: values.launcherPosition,
        disclosure_text: values.disclosureText.trim(),
      }),
    onSuccess: (data: WidgetSettingsResponse) => {
      toast.success("Widget appearance saved");
      qc.setQueryData(["widget-settings"], data);
      reset({
        brandColor: data.widget.brandColor,
        launcherPosition: data.widget.launcherPosition,
        disclosureText: data.widget.disclosureText,
      });
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not save appearance"),
  });

  if (settingsQuery.isPending) {
    return <Skeleton className="h-96 w-full" />;
  }
  if (settingsQuery.isError || !settingsQuery.data) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Widget appearance</CardTitle>
          <CardDescription>Couldn&apos;t load your widget settings.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" size="sm" onClick={() => void settingsQuery.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  const config = settingsQuery.data.widget;
  const snippet = settingsQuery.data.embed.snippet;
  const values = watch();
  const brandForPreview = HEX.test(values.brandColor?.trim() ?? "")
    ? values.brandColor.trim()
    : config.brandColor;

  const mailto = (() => {
    const subject = encodeURIComponent(`Install the ${config.name} chat widget`);
    const body = encodeURIComponent(
      `Hi,\n\nPlease add this snippet just before the closing </body> tag on every page of our website:\n\n${snippet}\n\nThat's it — the chat bubble will appear automatically.\n\nThanks!`,
    );
    return `mailto:?subject=${subject}&body=${body}`;
  })();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Widget appearance</CardTitle>
        <CardDescription>
          Brand the chat bubble and see it live. Welcome message, suggested
          questions and AI disclosure come from the sections above.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-8 lg:grid-cols-2">
          {/* Editor */}
          <form
            onSubmit={handleSubmit((v) => mutation.mutate(v))}
            noValidate
            className="order-2 lg:order-1"
          >
            <fieldset disabled={!isOwner} className="flex flex-col gap-4">
              <FormField
                label="Brand color"
                htmlFor="wa-brand"
                error={errors.brandColor?.message}
                hint="Drives the launcher, header and buttons."
              >
                <div className="flex items-center gap-2">
                  <input
                    type="color"
                    aria-label="Pick brand color"
                    value={expandHex(values.brandColor ?? config.brandColor)}
                    onChange={(e) =>
                      setValue("brandColor", e.target.value, {
                        shouldDirty: true,
                        shouldValidate: true,
                      })
                    }
                    className="h-9 w-12 shrink-0 cursor-pointer rounded-md border border-input bg-transparent p-1 disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={!isOwner}
                  />
                  <Input
                    id="wa-brand"
                    className="font-mono"
                    aria-invalid={!!errors.brandColor}
                    placeholder="#4f46e5"
                    {...register("brandColor")}
                  />
                </div>
              </FormField>

              <FormField
                label="Launcher position"
                htmlFor="wa-position"
                hint="Which corner the chat bubble sits in."
              >
                <Select id="wa-position" {...register("launcherPosition")}>
                  <option value="bottom-right">Bottom right</option>
                  <option value="bottom-left">Bottom left</option>
                </Select>
              </FormField>

              <FormField
                label="Disclosure text"
                htmlFor="wa-disclosure"
                error={errors.disclosureText?.message}
                hint="Shown under the first message when AI disclosure is on."
              >
                <Input
                  id="wa-disclosure"
                  placeholder="You're chatting with an AI assistant."
                  aria-invalid={!!errors.disclosureText}
                  {...register("disclosureText")}
                />
              </FormField>

              {isOwner ? (
                <div className="flex items-center gap-3">
                  <Button type="submit" disabled={mutation.isPending || !isDirty}>
                    {mutation.isPending ? "Saving…" : "Save appearance"}
                  </Button>
                  {isDirty ? (
                    <span className="text-xs text-muted-foreground">Unsaved changes.</span>
                  ) : null}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Only the workspace owner can change widget appearance.
                </p>
              )}
            </fieldset>
          </form>

          {/* Live preview */}
          <div className="order-1 flex flex-col gap-2 lg:order-2">
            <span className="text-xs font-medium text-muted-foreground">Live preview</span>
            <WidgetPreview
              name={config.name}
              brandColor={brandForPreview}
              welcomeMessage={config.welcomeMessage}
              disclosureText={values.disclosureText ?? config.disclosureText}
              aiDisclosure={config.aiDisclosure}
              suggestedQuestions={config.suggestedQuestions}
              launcherPosition={values.launcherPosition ?? config.launcherPosition}
            />
          </div>
        </div>

        {/* Embed code */}
        <div className="mt-8 flex flex-col gap-2 border-t border-border pt-6">
          <span className="text-sm font-medium">Embed code</span>
          <p className="text-xs text-muted-foreground">
            Paste this one line just before <code className="text-[11px]">&lt;/body&gt;</code>{" "}
            on every page. The bubble appears automatically.
          </p>
          <CopyField value={snippet} copyLabel="Copy embed code" block />
          <a href={mailto} className="self-start">
            <Button variant="outline" size="sm">
              <Mail aria-hidden />
              Send to my developer
            </Button>
          </a>
        </div>
      </CardContent>
    </Card>
  );
}
