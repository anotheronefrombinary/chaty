"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { zodResolver } from "@hookform/resolvers/zod";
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
import { signIn, signUp } from "@/lib/auth-client";
import { CURRENCIES } from "@/lib/format";
import { bootstrapTenant } from "@/lib/tenant";

/** Onboarding step 1 (SPEC §15.2): business name + default currency + credentials. */
const signupSchema = z.object({
  businessName: z
    .string()
    .trim()
    .min(2, { error: "Enter your business name" })
    .max(120, { error: "Keep it under 120 characters" }),
  currency: z.enum(CURRENCIES, { error: "Pick your default currency" }),
  email: z.email({ error: "Enter a valid email address" }),
  password: z
    .string()
    .min(8, { error: "At least 8 characters" })
    .max(128, { error: "Keep it under 128 characters" }),
});

type SignupValues = z.infer<typeof signupSchema>;

export default function SignupPage() {
  const router = useRouter();
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<SignupValues>({
    resolver: zodResolver(signupSchema),
    defaultValues: { businessName: "", currency: "GEL", email: "", password: "" },
  });

  /**
   * Two steps (auth agent contract): create the account, then provision the
   * workspace via /api/admin/bootstrap. Each step is retryable — if the
   * account already exists (e.g. bootstrap failed on a previous attempt),
   * we sign in with the given credentials and retry provisioning; the
   * endpoint treats an already-provisioned account as success.
   */
  async function onSubmit(values: SignupValues) {
    const { error: signUpError } = await signUp.email({
      name: values.businessName,
      email: values.email,
      password: values.password,
    });
    if (signUpError) {
      const { error: signInError } = await signIn.email({
        email: values.email,
        password: values.password,
      });
      if (signInError) {
        toast.error(signUpError.message ?? "Could not create your account");
        return;
      }
    }

    try {
      await bootstrapTenant({
        businessName: values.businessName,
        currency: values.currency,
      });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Your account was created, but the workspace setup failed — please try again.",
      );
      return;
    }

    toast.success("Workspace created — welcome to chaty");
    router.push("/overview");
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Create your workspace</CardTitle>
        <CardDescription>
          Step 1 of getting your agent live — takes about a minute.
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
            htmlFor="businessName"
            error={errors.businessName?.message}
          >
            <Input
              id="businessName"
              autoComplete="organization"
              placeholder="Acme Shoes"
              aria-invalid={!!errors.businessName}
              {...register("businessName")}
            />
          </FormField>
          <FormField
            label="Default currency"
            htmlFor="currency"
            error={errors.currency?.message}
            hint="Used for products that don't specify one. You can change it later."
          >
            <Select
              id="currency"
              aria-invalid={!!errors.currency}
              {...register("currency")}
            >
              {CURRENCIES.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </Select>
          </FormField>
          <FormField label="Email" htmlFor="email" error={errors.email?.message}>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              placeholder="you@company.com"
              aria-invalid={!!errors.email}
              {...register("email")}
            />
          </FormField>
          <FormField
            label="Password"
            htmlFor="password"
            error={errors.password?.message}
          >
            <Input
              id="password"
              type="password"
              autoComplete="new-password"
              aria-invalid={!!errors.password}
              {...register("password")}
            />
          </FormField>
          <Button type="submit" disabled={isSubmitting} className="mt-2">
            {isSubmitting ? "Creating workspace…" : "Create workspace"}
          </Button>
        </form>
        <p className="mt-4 text-center text-sm text-muted-foreground">
          Already have an account?{" "}
          <Link
            href="/login"
            className="font-medium text-foreground underline-offset-4 hover:underline"
          >
            Log in
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
