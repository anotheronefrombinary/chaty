"use client";

import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Mail, Plus, Send, Trash2 } from "lucide-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import {
  deleteNotificationRoute,
  listNotificationRoutes,
  saveHandoffGuidance,
  upsertNotificationRoute,
  type NotificationRouteView,
  type TenantEnvelope,
} from "@/components/settings/api";
import { FormField } from "@/components/form-field";
import { Badge } from "@/components/ui/badge";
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
import { getTenant } from "@/lib/tenant";

const guidanceSchema = z.object({
  guidance: z.string().trim().max(2000, { error: "Keep this under 2000 characters" }),
});
type GuidanceValues = z.infer<typeof guidanceSchema>;

const emailSchema = z.object({ email: z.email({ error: "Enter a valid email" }) });
type EmailValues = z.infer<typeof emailSchema>;

function targetLabel(route: NotificationRouteView): string {
  if (route.channel === "email") return String(route.target["email"] ?? "email");
  if (route.channel === "telegram") {
    const title = route.target["chat_title"];
    if (typeof title === "string" && title) return title;
    return `chat ${String(route.target["chat_id"] ?? "")}`;
  }
  return route.channel;
}

export function HandoffRulesEditor() {
  const qc = useQueryClient();
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant });
  const routesQuery = useQuery({
    queryKey: ["notification-routes"],
    queryFn: listNotificationRoutes,
  });
  const isOwner = tenantQuery.data?.role === "owner";

  const guidanceForm = useForm<GuidanceValues>({
    resolver: zodResolver(guidanceSchema),
    defaultValues: { guidance: "" },
  });
  const emailForm = useForm<EmailValues>({
    resolver: zodResolver(emailSchema),
    defaultValues: { email: "" },
  });

  const hydrated = React.useRef(false);
  React.useEffect(() => {
    const settings = tenantQuery.data?.tenant.settings;
    if (hydrated.current || !settings) return;
    hydrated.current = true;
    const raw = settings["handoff_guidance"];
    guidanceForm.reset({ guidance: typeof raw === "string" ? raw : "" });
  }, [tenantQuery.data, guidanceForm]);

  const guidanceMutation = useMutation({
    mutationFn: (values: GuidanceValues) => saveHandoffGuidance(values.guidance.trim()),
    onSuccess: (data: TenantEnvelope) => {
      toast.success("Handoff rules saved");
      qc.setQueryData(["tenant"], data);
      const raw = data.tenant.settings["handoff_guidance"];
      guidanceForm.reset({ guidance: typeof raw === "string" ? raw : "" });
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not save handoff rules"),
  });

  const addEmailMutation = useMutation({
    mutationFn: (values: EmailValues) =>
      upsertNotificationRoute({
        event: "handoff",
        channel: "email",
        target: { email: values.email.trim() },
      }),
    onSuccess: async () => {
      toast.success("Email contact added");
      emailForm.reset({ email: "" });
      await qc.invalidateQueries({ queryKey: ["notification-routes"] });
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not add email contact"),
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => deleteNotificationRoute(id),
    onSuccess: async () => {
      toast.success("Contact removed");
      await qc.invalidateQueries({ queryKey: ["notification-routes"] });
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not remove contact"),
  });

  if (tenantQuery.isPending) {
    return <Skeleton className="h-80 w-full" />;
  }

  const handoffRoutes = (routesQuery.data ?? []).filter((r) => r.event === "handoff");

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Handoff &amp; escalation</CardTitle>
        <CardDescription>
          When the agent should pull in a human, and where those alerts go.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {/* When to hand off */}
        <form
          onSubmit={guidanceForm.handleSubmit((v) => guidanceMutation.mutate(v))}
          noValidate
        >
          <fieldset disabled={!isOwner} className="flex flex-col gap-4">
            <FormField
              label="When to hand off"
              htmlFor="handoff-guidance"
              error={guidanceForm.formState.errors.guidance?.message}
              hint="Guidance for the agent, e.g. “Hand off for refunds, complaints, or anything about an existing order.” Safety escalations (angry customers, explicit requests for a human) always trigger regardless."
            >
              <Textarea
                id="handoff-guidance"
                rows={3}
                placeholder={"Hand off for refunds and complaints.\nAlways hand off if the customer asks to speak to a person."}
                aria-invalid={!!guidanceForm.formState.errors.guidance}
                {...guidanceForm.register("guidance")}
              />
            </FormField>
            {isOwner ? (
              <Button
                type="submit"
                className="self-start"
                disabled={guidanceMutation.isPending || !guidanceForm.formState.isDirty}
              >
                {guidanceMutation.isPending ? "Saving…" : "Save handoff rules"}
              </Button>
            ) : null}
          </fieldset>
        </form>

        {/* Contact targets */}
        <div className="flex flex-col gap-3 border-t border-border pt-6">
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">Contact targets</span>
            <p className="text-xs text-muted-foreground">
              Where handoff alerts are delivered. Add an email here; Telegram
              groups/topics are set up under Integrations.
            </p>
          </div>

          {routesQuery.isPending ? (
            <Skeleton className="h-10 w-full" />
          ) : handoffRoutes.length === 0 ? (
            <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
              No contact targets yet. Handoffs are still recorded in your
              dashboard — add an email to get notified.
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {handoffRoutes.map((route) => (
                <li
                  key={route.id}
                  className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {route.channel === "telegram" ? (
                      <Send className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    ) : (
                      <Mail className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <Badge variant="secondary" className="capitalize">
                      {route.channel}
                    </Badge>
                    <span className="truncate text-sm">{targetLabel(route)}</span>
                  </span>
                  {isOwner ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Remove contact"
                      title="Remove contact"
                      onClick={() => removeMutation.mutate(route.id)}
                      disabled={removeMutation.isPending}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}

          {isOwner ? (
            <form
              onSubmit={emailForm.handleSubmit((v) => addEmailMutation.mutate(v))}
              noValidate
              className="flex items-start gap-2"
            >
              <div className="flex flex-1 flex-col gap-1">
                <Input
                  type="email"
                  placeholder="alerts@yourstore.com"
                  aria-label="Handoff alert email"
                  aria-invalid={!!emailForm.formState.errors.email}
                  {...emailForm.register("email")}
                />
                {emailForm.formState.errors.email ? (
                  <p role="alert" className="text-xs text-destructive">
                    {emailForm.formState.errors.email.message}
                  </p>
                ) : null}
              </div>
              <Button type="submit" variant="outline" disabled={addEmailMutation.isPending}>
                <Plus aria-hidden />
                {addEmailMutation.isPending ? "Adding…" : "Add email"}
              </Button>
            </form>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
