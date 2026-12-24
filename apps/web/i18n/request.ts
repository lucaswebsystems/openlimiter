import { hasLocale } from "next-intl";
import { getRequestConfig } from "next-intl/server";
import { routing } from "./routing";

/**
 * What a request is told about its language.
 *
 * Both the public pages and the private app variants set their static locale.
 * The blog has no locale segment and uses the default.
 *
 * The catalog is imported, not fetched. It is a build time module, so a locale's
 * messages are compiled into that locale's prerendered pages and no page ever
 * waits on a network round trip to know what it says.
 */
export default getRequestConfig(async ({ requestLocale }) => {
  const requested = await requestLocale;
  const locale = hasLocale(routing.locales, requested) ? requested : routing.defaultLocale;

  return {
    locale,
    messages: (await import(`../messages/${locale}.json`)).default,
  };
});
