"use client";

import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { KeyRound, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";

import { CopyField } from "@/components/settings/copy-field";
import {
  regenerateWidgetKey,
  saveWorkspaceName,
  type TenantEnvelope,
} from "@/components/settings/api";
import { FormField } from "@/components/form-field";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { getTenant } from "@/lib/tenant";

const schema = z.object({
  name: z.string().trim().min(1, { error: "Enter a workspace name" }).max(120),
});
type FormValues = z.infer<typeof schema>;

export function WorkspaceKeyCard() {
  const qc = useQueryClient();
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant });
  const [confirmOpen, setConfirmOpen] = React.useState(false);

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: { name: "" },
  });

  const hydrated = React.useRef(false);
  React.useEffect(() => {
    const tenant = tenantQuery.data?.tenant;
    if (hydrated.current || !tenant) return;
    hydrated.current = true;
    reset({ name: tenant.name });
  }, [tenantQuery.data, reset]);

  const isOwner = tenantQuery.data?.role === "owner";

  const nameMutation = useMutation({
    mutationFn: (values: FormValues) => saveWorkspaceName(values.name.trim()),
    onSuccess: (data: TenantEnvelope) => {
      toast.success("Workspace name saved");
      qc.setQueryData(["tenant"], data);
      reset({ name: data.tenant.name });
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not save workspace name"),
  });

  const regenMutation = useMutation({
    mutationFn: regenerateWidgetKey,
    onSuccess: async (data) => {
      setConfirmOpen(false);
      toast.success("New widget key generated — re-paste your embed snippet.");
      // Sync the tenant cache (new publicKey) + any widget-settings/embed cache.
      const current = qc.getQueryData<TenantEnvelope>(["tenant"]);
      if (current) qc.setQueryData(["tenant"], { ...current, tenant: data.tenant });
      await qc.invalidateQueries({ queryKey: ["tenant"] });
      await qc.invalidateQueries({ queryKey: ["widget-settings"] });
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not regenerate the key"),
  });

  if (tenantQuery.isPending) {
    return <Skeleton className="h-72 w-full max-w-2xl" />;
  }

  const publicKey = tenantQuery.data?.tenant.publicKey ?? "";

  return (
    <Card className="max-w-2xl">
      <CardHeader>
        <CardTitle className="text-base">Workspace &amp; widget key</CardTitle>
        <CardDescription>
          Your workspace name and the public key that ties the widget to your account.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <form
          onSubmit={handleSubmit((values) => nameMutation.mutate(values))}
          noValidate
          className="flex flex-col gap-4"
        >
          <fieldset disabled={!isOwner} className="flex flex-col gap-4">
            <FormField
              label="Workspace name"
              htmlFor="workspace-name"
              error={errors.name?.message}
              hint="Used across your dashboard and the widget title."
            >
              <Input id="workspace-name" aria-invalid={!!errors.name} {...register("name")} />
            </FormField>
            {isOwner ? (
              <Button
                type="submit"
                className="self-start"
                disabled={nameMutation.isPending || !isDirty}
              >
                {nameMutation.isPending ? "Saving…" : "Save name"}
              </Button>
            ) : null}
          </fieldset>
        </form>

        <div className="flex flex-col gap-2 border-t border-border pt-6">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" aria-hidden />
            <span className="text-sm font-medium">Widget public key</span>
          </div>
          <p className="text-xs text-muted-foreground">
            Safe to expose — it identifies your widget in the browser. It is not a
            secret; it grants no admin access. Get the full embed snippet under{" "}
            <span className="font-medium">Agent → Widget appearance</span>.
          </p>
          <CopyField value={publicKey} copyLabel="Copy public key" />

          {isOwner ? (
            <div className="mt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirmOpen(true)}
                disabled={regenMutation.isPending}
              >
                <RefreshCw aria-hidden />
                Regenerate key
              </Button>
            </div>
          ) : null}
        </div>
      </CardContent>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Regenerate the widget key?</DialogTitle>
            <DialogDescription>
              This immediately breaks every widget that is already installed with
              the old key. Your agent keeps working, but the chat bubble will stop
              appearing on your site until you re-paste the new embed snippet
              everywhere it&apos;s installed.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirmOpen(false)}
              disabled={regenMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => regenMutation.mutate()}
              disabled={regenMutation.isPending}
            >
              {regenMutation.isPending ? "Regenerating…" : "Yes, regenerate"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
