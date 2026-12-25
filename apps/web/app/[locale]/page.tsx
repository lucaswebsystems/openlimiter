import { getTranslations } from "next-intl/server";
import type { ReactNode } from "react";
import { AboutCard } from "@/components/about-card";
import { BrandLockup } from "@/components/brand";
import { DeviceFrame } from "@/components/device-frame";
import { Faq } from "@/components/faq";
import { Hero } from "@/components/hero";
import { IntegrationStrip } from "@/components/integration-strip";
import { JsonLd } from "@/components/json-ld";
import { Pricing } from "@/components/pricing";
import { ReleaseOverview } from "@/components/release-overview";
import { SiteLink } from "@/components/site-link";
import { SHELL } from "@/components/ui";
import { WorksWith } from "@/components/works-with";
import {
  organizationSchema,
  softwareApplicationSchema,
  websiteSchema,
} from "@/lib/jsonld";
import { reveal } from "@/lib/motion";
import { type LocaleParams, pageLocale } from "@/i18n/params";

/**
 * The home page.
 *
 * One column, one width, top to bottom. The header, the hero, the product
 * frame, every section below it and the footer all render inside SHELL, so the
 * page has a single left edge and a single right edge and no band is narrower
 * than the one above it. Sections sit 96 pixels apart.
 *
 * The order ends on price. Everything that explains the product runs first, the
 * questions come after it, and only then does the page ask for money, which is
 * the order a reader who has not decided yet actually reads in.
 *
 * A row that needs to run wider than its text, namely the sliding strip, uses
 * FULL_BLEED to cancel the shell's padding rather than inventing a width of its
 * own. There is no other exception anywhere on the page.
 *
 * The FAQ carries its own structured data on the visible questions below.
 */

/**
 * The two sections this page used to spend a screen each on.
 *
 * "Read, bound, hand over" walked through the agent context block, and "Fully
 * scriptable" walked through the command line, and between them they were most
 * of the page's word count for a reader who had already decided. Both stories
 * are told properly in the documentation and one of them is on a phone card
 * further up, so the page keeps one line and gives the screen back.
 */
async function DocsLine() {
  const t = await getTranslations("home");

  /* One sentence with two links inside it, so it is one message with two tags
     rather than five fragments a translator would have to reassemble. The word
     order around the links is theirs to change. */
  const linkClass =
    "focus-ring rounded text-accent transition-colors hover:text-accent-hover";

  return (
    <p
      className="w-full text-center text-sm leading-relaxed text-muted"
      {...reveal}
    >
      {t.rich("docsLine", {
        agentContext: (chunks) => (
          <SiteLink href="/docs/agent-context" className={linkClass}>
            {chunks}
          </SiteLink>
        ),
        cli: (chunks) => (
          <SiteLink href="/docs/cli" className={linkClass}>
            {chunks}
          </SiteLink>
        ),
      })}
    </p>
  );
}

async function BridgeBand() {
  const t = await getTranslations("home");

  return (
    <div
      className="flex flex-col items-center gap-1.5 px-6 py-16 md:py-24"
      {...reveal}
    >
      <BrandLockup
        markClassName="h-6 w-6 flex-none text-brand"
        wordClassName="text-base"
      />
      <p className="w-full text-center text-lg text-soft">{t("bridge.line")}</p>
      <p className="w-full text-center text-sm text-muted">
        {t("bridge.note")}
      </p>
    </div>
  );
}

function SectionBand({ children }: { children: ReactNode }) {
  return <div className="py-16 md:py-24">{children}</div>;
}

export default async function Home({ params }: LocaleParams) {
  const locale = await pageLocale(params);

  return (
    <main id="main">
      <JsonLd data={organizationSchema()} />
      <JsonLd data={await websiteSchema(locale)} />
      <JsonLd data={await softwareApplicationSchema(locale)} />
      <Hero />
      <DeviceFrame />
      <BridgeBand />
      <div className={SHELL}>
        <div>
          <SectionBand>
            <IntegrationStrip />
          </SectionBand>
          <SectionBand>
            <WorksWith />
          </SectionBand>
          <SectionBand>
            <ReleaseOverview />
          </SectionBand>
          <SectionBand>
            <DocsLine />
          </SectionBand>
          <SectionBand>
            <Faq locale={locale} />
          </SectionBand>
          {/* Price last, after every question a reader could have had. It keeps
              its own anchor, which the header button and the pricing links in
              the documentation both point at. */}
          <SectionBand>
            <Pricing />
          </SectionBand>
          <SectionBand>
            <AboutCard />
          </SectionBand>
        </div>
      </div>
    </main>
  );
}
