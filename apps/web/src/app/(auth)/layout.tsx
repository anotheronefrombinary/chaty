import Link from "next/link";
import { MessageSquareText } from "lucide-react";

export default function AuthLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-10">
      <Link
        href="/"
        className="flex items-center gap-2 font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <MessageSquareText className="size-5" aria-hidden />
        chaty
      </Link>
      <div className="w-full max-w-sm">{children}</div>
    </div>
  );
}
