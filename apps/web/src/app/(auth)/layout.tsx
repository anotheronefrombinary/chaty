import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Wordmark } from "@/components/marketing/chrome/wordmark";
import { auth } from "@/lib/auth";

export default async function AuthLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // Already signed in → the login/signup forms make no sense (a second
  // sign-in/sign-up would silently swap the session). Send them to the app;
  // the dashboard shell recovers the no-tenant case in place.
  const session = await auth.api.getSession({ headers: await headers() });
  if (session) {
    redirect("/overview");
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <Link
        href="/"
        className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
      >
        <Wordmark />
      </Link>
      <div className="w-full max-w-sm">{children}</div>
    </div>
  );
}
