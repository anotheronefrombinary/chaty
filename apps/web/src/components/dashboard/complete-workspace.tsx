"use client";

import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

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
import { CURRENCIES } from "@/lib/format";
import { bootstrapTenant } from "@/lib/tenant";

const schema = z.object({
  businessName: z
    .string()
    .trim()
    .min(2, { error: "Enter your business name" })
    .max(120, { error: "Keep it under 120 characters" }),
  currency: z.enum(CURRENCIES, { error: "Pick your default currency" }),
});

type Values = z.infer<typeof schema>;

/**
 * Shown when a signed-in user has no tenant yet (guard code "no_tenant") —
 * e.g. the bootstrap call failed mid-signup. Completes provisioning in place
 * so the account never gets stuck half-onboarded.
 */
export function CompleteWorkspace() {
  const queryClient = useQueryClient();
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { businessName: "", currency: "GEL" },
  });

  async function onSubmit(values: Values) {
    try {
      await bootstrapTenant(values);
      toast.success("Workspace ready");
      await queryClient.invalidateQueries({ queryKey: ["tenant"] });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Setup failed — try again",
      );
    }
  }

  return (
    <div className="mx-auto mt-10 w-full max-w-md">
      <Card>
        <CardHeader>
          <CardTitle>Finish setting up your workspace</CardTitle>
          <CardDescription>
            Your account exists, but the workspace wasn&apos;t created yet.
            One more step and you&apos;re in.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={handleSubmit(onSubmit)}
            className="flex flex-col gap-4"
            noValidate
          >
            <FormField
              label="Business name"
              htmlFor="ws-name"
              error={errors.businessName?.message}
            >
              <Input
                id="ws-name"
                placeholder="Acme Shoes"
                aria-invalid={!!errors.businessName}
                {...register("businessName")}
              />
            </FormField>
            <FormField
              label="Default currency"
              htmlFor="ws-currency"
              error={errors.currency?.message}
            >
              <Select id="ws-currency" {...register("currency")}>
                {CURRENCIES.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </Select>
            </FormField>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? "Creating…" : "Create workspace"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
