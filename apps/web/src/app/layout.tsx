import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";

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

export const metadata: Metadata = {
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
        className={`${geistSans.variable} ${geistMono.variable} min-h-dvh font-sans antialiased`}
      >
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
