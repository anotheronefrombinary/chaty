"use client";

import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { Skeleton } from "@/components/ui/skeleton";
import { getProfile, saveProfile, type UserProfile } from "@/components/settings/api";

const schema = z.object({
  name: z.string().trim().min(1, { error: "Enter your name" }).max(120),
});
type FormValues = z.infer<typeof schema>;

export function ProfileCard() {
  const qc = useQueryClient();
  const profileQuery = useQuery({ queryKey: ["profile"], queryFn: getProfile });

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
    const user = profileQuery.data?.user;
    if (hydrated.current || !user) return;
    hydrated.current = true;
    reset({ name: user.name });
  }, [profileQuery.data, reset]);

  const mutation = useMutation({
    mutationFn: (values: FormValues) => saveProfile(values.name.trim()),
    onSuccess: (data: { user: UserProfile }) => {
      toast.success("Profile updated");
      qc.setQueryData(["profile"], data);
      reset({ name: data.user.name });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not update profile");
    },
  });

  if (profileQuery.isPending) {
    return <Skeleton className="h-56 w-full max-w-2xl" />;
  }

  const email = profileQuery.data?.user.email ?? "";
  const emailVerified = profileQuery.data?.user.emailVerified ?? false;

  return (
    <Card className="max-w-2xl">
      <CardHeader>
        <CardTitle className="text-base">Your profile</CardTitle>
        <CardDescription>The name and email on your account.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={handleSubmit((values) => mutation.mutate(values))}
          noValidate
          className="flex flex-col gap-4"
        >
          <FormField
            label="Name"
            htmlFor="profile-name"
            error={errors.name?.message}
            hint="Shown to your team; customers never see it."
          >
            <Input
              id="profile-name"
              autoComplete="name"
              aria-invalid={!!errors.name}
              {...register("name")}
            />
          </FormField>

          <FormField
            label="Email"
            htmlFor="profile-email"
            hint={
              emailVerified
                ? "Changing your sign-in email needs verification — it arrives with our email provider."
                : "Changing your sign-in email arrives with our email provider."
            }
          >
            <Input
              id="profile-email"
              type="email"
              value={email}
              readOnly
              disabled
              className="cursor-not-allowed"
            />
          </FormField>

          <div className="flex items-center gap-3">
            <Button type="submit" disabled={mutation.isPending || !isDirty}>
              {mutation.isPending ? "Saving…" : "Save profile"}
            </Button>
            {isDirty ? (
              <span className="text-xs text-muted-foreground">You have unsaved changes.</span>
            ) : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
