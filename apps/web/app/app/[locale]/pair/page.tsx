import type { LocaleParams } from "@/i18n/params";
import { AppMessages, appMetadata } from "@/app/app/app-messages";
import { PairFlow } from "../../pair/pair-flow";
import { BrandLockup } from "@/components/brand";

/**
 * The page a phone lands on after scanning the desktop's QR code.
 *
 * It is deliberately out of every index: the address is only ever reached by
 * scanning a code that lives for two minutes, and a search result pointing at
 * it could only ever be a dead end. The code itself arrives in the URL
 * fragment, which no server ever sees, so this page is static and everything
 * that matters happens in the browser.
 */

export const generateMetadata = async ({ params }: LocaleParams) => ({
  ...await appMetadata(params, "/app/pair"),
  manifest: "/pair.webmanifest",
  /*
   * Nothing that leaves this page may carry its address. The pairing code
   * arrives in the fragment, which a referrer would not include anyway, but
   * the rule is stated rather than assumed: no navigation, preload or asset
   * this page touches sends a referrer header at all.
   */
  referrer: "no-referrer" as const,
});

export default function PairPage({ params }: LocaleParams) {
  return (
    <AppMessages page="/app/pair" params={params}>
      <div className="ol-splash" aria-hidden="true">
        <BrandLockup
          markClassName="ol-splash-mark h-12 w-12 flex-none text-brand"
          wordClassName="text-3xl"
        />
      </div>
      <main id="main" className="ol-product-shell ol-phone-shell ol-shell mx-auto w-full max-w-md">
        <div className="ol-pair-lockup">
          <BrandLockup
            markClassName="h-7 w-7 flex-none text-brand"
            wordClassName="ol-product-wordmark text-lg"
          />
        </div>
        <PairFlow
          lockup={
            <BrandLockup
              markClassName="h-7 w-7 flex-none text-brand"
              wordClassName="ol-product-wordmark text-lg"
            />
          }
        />
      </main>
    </AppMessages>
  );
}
