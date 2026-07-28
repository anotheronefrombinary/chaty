import type { Metadata } from "next";
import { Geist, Geist_Mono, Noto_Sans_Georgian } from "next/font/google";

import { siteBaseUrl } from "@/lib/marketing/seo";

import { Providers } from "./providers";

import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin", "latin-ext"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

/**
 * Georgian glyph coverage (Geist has none). `preload: false` is load-bearing:
 * Google emits this face with a `unicode-range`, so the browser downloads it
 * only when a Georgian character actually renders — the English site and the
 * dashboard pay nothing for it. Appended AFTER Geist in `--font-sans`
 * (globals.css), so Latin never falls through to it.
 */
const notoSansGeorgian = Noto_Sans_Georgian({
  variable: "--font-noto-georgian",
  subsets: ["georgian"],
  preload: false,
});

export const metadata: Metadata = {
  // Required for the marketing surface: without it, Next resolves OG/canonical
  // URLs relative to nothing and emits broken (relative) og:url / og:image.
  metadataBase: new URL(siteBaseUrl()),
  title: {
    default: "chaty — AI support agent for your store",
    template: "%s · chaty",
  },
  description:
    "chaty answers your customers from your own catalog and knowledge — grounded, multilingual, on your site in minutes.",
};

/**
 * Dynamic rendering for the whole app: Next 16's webpack build (the only
 * bundler that currently resolves this monorepo — see next.config.ts) crashes
 * prerendering internal error pages under React 19.2
 * (vercel/next.js#85668 / #84994). This is an authed dashboard — static
 * optimization buys nothing here; revisit when the upstream bug is fixed.
 */
export const dynamic = "force-dynamic";

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} ${notoSansGeorgian.variable} min-h-dvh font-sans antialiased`}
      >
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
