import type { Locale } from "@/i18n/locales";

/** The cookie holding a reader's own choice of language. Written by a click. */
export const LOCALE_COOKIE = "NEXT_LOCALE";

/** A year, which is what a deliberate choice of language deserves. */
export const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * Writing down a reader's choice of language.
 *
 * The site and app controls share this cookie. The middleware never writes it
 * and neither does next-intl, which is what keeps its meaning exact. It says a
 * person decided, and it is the reason the banner is asked once rather than on
 * every page. It is the only cookie the site writes before a phone is paired.
 *
 * The event tells the offer banner, in this tab, that the question was answered
 * by some other control. Cookies do not notify, and a banner that only reads
 * them on mount can outlive the choice it asked about: a switcher link opened
 * into a new tab records the answer while the old tab keeps offering.
 */
export const LOCALE_CHOSEN_EVENT = "ol:locale-chosen";

export function rememberLocale(locale: Locale): Promise<void> | undefined {
  if (typeof document === "undefined") return;

  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${LOCALE_COOKIE}=${locale}; Path=/; Max-Age=${LOCALE_COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
  window.dispatchEvent(new CustomEvent(LOCALE_CHOSEN_EVENT));

  return saveOfflineLocale(locale);
}

// Older workers cannot read cookies. Include choices made before installation.
export async function saveOfflineLocale(locale: Locale) {
  if ("cookieStore" in window || !("caches" in window)) return;
  try {
    const cache = await caches.open("openlimiter-language");
    if (document.cookie.split(/;\s*/u).includes(LOCALE_COOKIE + "=" + locale)) {
      await cache.put("/app-language", Response.json({ locale, expires: Date.now() + LOCALE_COOKIE_MAX_AGE * 1000 }));
    } else {
      await cache.delete("/app-language");
    }
  } catch { /* Storage can be disabled. */ }
}
