import { getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/locales";
import { homeUrl } from "@/lib/jsonld";
import { ProductShot } from "./device-frame";
import { reveal, revealGroup } from "@/lib/motion";

/**
 * Frequently asked questions.
 *
 * Native `details` elements, so the whole block ships without a line of
 * JavaScript, keeps the keyboard and screen reader behaviour the browser
 * already provides, and never renders an answer at zero opacity waiting to be
 * revealed. A closed answer is simply not painted.
 *
 * FAQPage microdata lets crawlers read the visible copy without a second
 * set of translations in both the HTML and the React payload.
 */
const FAQ_IDS = [
  "whatLeaves",
  "safeToPoint",
  "promptHook",
  "providersToday",
  "apiKey",
  "routing",
  "connectorBreaks",
  "desktopOrPhone",
  "free",
  "pro",
  "alerts",
  "phoneAccess",
  "spendCeiling",
] as const;

/**
 * The chevron. One glyph that rotates a quarter turn on open rather than two
 * glyphs swapping places, which is what a reader expects from an accordion and
 * what the pointer response elsewhere on the site already implies.
 */
function Chevron() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-4 w-4 flex-none text-muted transition-transform duration-200 group-open:rotate-90 group-hover:text-accent"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m9 5 7 7-7 7" />
    </svg>
  );
}

export async function Faq({ locale }: { locale: Locale }) {
  const t = await getTranslations("faq");
  const release = await getTranslations("home.release");

  /* The product on the left, the questions in one column on the right
     (founder's order, 2026-10-01): a grid of cards left an odd question alone
     at the bottom, and one column reads whatever the count. On a phone the
     questions stand alone. */
  return (
    <div id="faq" className="space-y-6" itemScope itemType="https://schema.org/FAQPage" itemID={`${homeUrl(locale)}/#faq`}>
      <meta itemProp="inLanguage" content={locale} />
      <h2 className="text-center text-3xl font-medium text-heading" {...reveal}>
        {t("title")}
      </h2>
      <div className="grid grid-cols-1 gap-[var(--ol-space-6)] lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-start">
        <div className="hidden lg:sticky lg:top-[calc(var(--ol-header-h)+var(--ol-space-5))] lg:block" {...reveal}>
          <ProductShot name="edge-panel" alt={release("rail.unfoldedAlt")} />
        </div>
        <div className="space-y-3 text-left" {...revealGroup}>
          {FAQ_IDS.map((id) => (
            <details
              key={id}
              itemProp="mainEntity"
              itemScope
              itemType="https://schema.org/Question"
              className="lift-sm elev-1 group rounded-xl border border-hairline bg-surface transition-colors hover:border-hairline-strong open:border-hairline-strong open:bg-raised"
              {...reveal}
            >
              <summary className="focus-ring-inset flex cursor-pointer list-none items-start gap-3 rounded-xl px-4 py-3.5 text-sm font-medium text-heading transition-colors duration-200 group-hover:text-accent">
                <Chevron />
                <span className="heading-face min-w-0" itemProp="name">{t(`items.${id}.question`)}</span>
              </summary>
              <div
                className="border-t border-hairline px-4 py-3.5 pl-11 text-sm leading-relaxed text-muted"
                itemProp="acceptedAnswer"
                itemScope
                itemType="https://schema.org/Answer"
              >
                <span itemProp="text">{t(`items.${id}.answer`)}</span>
              </div>
            </details>
          ))}
        </div>
      </div>
    </div>
  );
}
