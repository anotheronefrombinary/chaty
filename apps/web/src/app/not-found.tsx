import Link from "next/link";

/** Hook-free on purpose — error surfaces must survive prerendering. */
export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-sm font-medium text-muted-foreground">404</p>
      <h1 className="text-2xl font-semibold tracking-tight">
        This page doesn&apos;t exist
      </h1>
      <p className="max-w-sm text-sm text-muted-foreground">
        The link may be outdated, or the page moved. Your catalog and
        conversations are safe.
      </p>
      <Link
        href="/overview"
        className="mt-2 inline-flex h-9 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
      >
        Back to dashboard
      </Link>
    </div>
  );
}
