import { getTranslations } from "next-intl/server";
import type { ReactNode } from "react";
import { AnnouncementBar } from "@/components/announcement-bar";
import { Footer } from "@/components/footer";
import { LocaleOffer, type LocaleOfferCopy } from "@/components/locale-offer";
import { Nav } from "@/components/nav";
import { Reveal } from "@/components/reveal";
import { SiteDocument } from "@/components/site-document";
import { SiteAnalytics } from "@/components/site-analytics";
import { LOCALES, type Locale } from "@/i18n/locales";
import { announceArmScript } from "@/lib/announce";
import { markArmScript } from "@/lib/brand";
import { motionArmScript } from "@/lib/motion";

const MARKETING_CLIENT_NAMESPACES = [
  "common",
  "nav",
  "announce",
  "localeSwitcher",
  "proPortal",
  "signIn",
  "deviceFrame",
] as const;

/**
 * The offer banner's copy, in every language, gathered at build time.
 *
 * The banner is the one thing on the site written in a language the page is not
 * in: it appears on an English page to offer German, so it cannot read the
 * English page's catalog. Rather than inventing a second home for those strings,
 * the catalogs are read here, at build time, and the three lines per locale ride
 * down as a prop. Fifteen short strings, no request, no second source of truth.
 */
async function localeOfferCopy(): Promise<LocaleOfferCopy> {
  const entries = await Promise.all(
    LOCALES.map(async (locale) => {
      const t = await getTranslations({ locale, namespace: "localeOffer" });
      return [
        locale,
        { title: t("title"), action: t("action"), dismiss: t("dismiss") },
      ] as const;
    })
  );
  return Object.fromEntries(entries) as LocaleOfferCopy;
}

export async function SiteHtml({
  locale,
  children,
  /* The blog and global 404 have no translated counterparts. */
  localised = true,
}: Readonly<{
  locale: Locale;
  children: ReactNode;
  localised?: boolean;
}>) {
  const offer = localised ? await localeOfferCopy() : null;

  return (
    <SiteDocument
      locale={locale}
      namespaces={MARKETING_CLIENT_NAMESPACES}
      beforePaint={
        <>
          <script dangerouslySetInnerHTML={{ __html: markArmScript }} />
          <script dangerouslySetInnerHTML={{ __html: motionArmScript }} />
          <script dangerouslySetInnerHTML={{ __html: announceArmScript }} />
        </>
      }
    >
      <AnnouncementBar />
      {/* The header and hero share one grid cell so the bar floats over the fold. */}
      <div className="page-overlap">
        <Nav localised={localised} />
        {children}
      </div>
      <Footer localised={localised} />
      <Reveal />
      {offer !== null && <LocaleOffer locale={locale} copy={offer} />}
      <SiteAnalytics />
    </SiteDocument>
  );
}
