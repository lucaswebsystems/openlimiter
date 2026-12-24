import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import { Inter } from "next/font/google";
import type { ReactNode } from "react";
import { ScrollTop } from "@/components/scroll-top";
import type { Locale } from "@/i18n/locales";
import { themeArmScript } from "@/lib/theme";
import "@/app/globals.css";

const inter = Inter({
  subsets: ["latin"],
  display: "swap",
  variable: "--ol-font-inter",
  preload: true,
});

type Namespace = string | readonly [string, ...string[]];

export function pickClientMessages(messages: AbstractIntlMessages, namespaces: readonly Namespace[]) {
  return Object.fromEntries(namespaces.map(entry => {
    if (typeof entry === "string") return [entry, messages[entry]];
    const [name, ...keys] = entry;
    const group = messages[name];
    if (!group || typeof group === "string") throw new Error("Missing namespace " + name);
    return [name, Object.fromEntries(keys.map(key => [key, group[key]]))];
  }));
}

/* Shared paint, language and keyboard controls. Only the site supplies marketing content. */
export async function SiteDocument({
  locale,
  children,
  namespaces,
  beforePaint,
}: Readonly<{
  locale: Locale;
  children: ReactNode;
  namespaces: readonly Namespace[];
  beforePaint?: ReactNode;
}>) {
  const messages = await getMessages({ locale });
  const t = await getTranslations({ locale, namespace: "common" });

  const clientMessages = pickClientMessages(messages, namespaces);

  return (
    <html lang={locale} className={inter.variable} suppressHydrationWarning>
      <body className="min-h-screen bg-canvas font-sans text-body antialiased selection:bg-accent-subtle selection:text-heading">
        {/* These synchronous scripts are the first body children, before any
            visible content, so stored presentation state is applied before
            paint without maintaining a hand written document head. */}
        <script dangerouslySetInnerHTML={{ __html: themeArmScript }} />
        {beforePaint}
        <NextIntlClientProvider locale={locale} messages={clientMessages}>
          <a
            href="#main"
            className="focus-ring sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:border focus:border-hairline focus:bg-surface focus:px-3 focus:py-2 focus:text-sm focus:text-heading"
          >
            {t("skipToContent")}
          </a>
          {children}
          <ScrollTop />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
