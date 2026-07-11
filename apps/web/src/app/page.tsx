import Link from "next/link";
import { headers } from "next/headers";
import { ArrowRight, LayoutDashboard, MessageSquareText } from "lucide-react";

import { Button } from "@/components/ui/button";
import { auth } from "@/lib/auth";

/**
 * Minimal public landing. The full marketing site (SPEC §15.1 — live demo
 * widget, pricing, FAQ) is a separate pre-pilot task; this page just routes
 * visitors to the product — signed-in visitors to their dashboard.
 */
export default async function LandingPage() {
  const session = await auth.api.getSession({ headers: await headers() });
  const signedIn = !!session;

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex items-center justify-between px-6 py-4 sm:px-10">
        <div className="flex items-center gap-2 font-semibold">
          <MessageSquareText className="size-5" aria-hidden />
          chaty
        </div>
        <nav className="flex items-center gap-2">
          {signedIn ? (
            <Link href="/overview">
              <Button>
                <LayoutDashboard aria-hidden />
                Dashboard
              </Button>
            </Link>
          ) : (
            <>
              <Link href="/login">
                <Button variant="ghost">Log in</Button>
              </Link>
              <Link href="/signup">
                <Button>Get started</Button>
              </Link>
            </>
          )}
        </nav>
      </header>

      <main className="flex flex-1 items-center justify-center px-6">
        <div className="mx-auto max-w-2xl pb-24 text-center">
          <p className="mb-4 inline-block rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground">
            AI support that only says what it knows
          </p>
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            Your store&apos;s AI agent, grounded in your catalog
          </h1>
          <p className="mx-auto mt-4 max-w-xl text-lg text-muted-foreground text-pretty">
            chaty answers customers from your products and knowledge base —
            real prices, real stock, in your customer&apos;s language. No
            invented answers, ever.
          </p>
          <div className="mt-8 flex items-center justify-center gap-3">
            {signedIn ? (
              <Link href="/overview">
                <Button size="lg">
                  Go to your dashboard
                  <ArrowRight aria-hidden />
                </Button>
              </Link>
            ) : (
              <>
                <Link href="/signup">
                  <Button size="lg">
                    Create your agent
                    <ArrowRight aria-hidden />
                  </Button>
                </Link>
                <Link href="/login">
                  <Button size="lg" variant="outline">
                    Log in
                  </Button>
                </Link>
              </>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
