import type { LocaleParams } from "@/i18n/params";
import { AppMessages, appMetadata } from "@/app/app/app-messages";
import { AppSurface } from "../surface";
import { BrandLockup } from "@/components/brand";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEVICE_SESSION_KEY } from "@/lib/device-session";
import { appFiles } from "@/scripts/app-assets";

// The parser can request the chosen scripts while React is still downloading.
function preloadView() {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), process.env.OL_DIST_DIR ?? ".next", "react-loadable-manifest.json"), "utf8"));
  const scripts = (name: string) => JSON.stringify(appFiles(manifest, "surface", name).filter(file => file.endsWith(".js")));
  return `(()=>{let device=false;try{
    const s=JSON.parse(localStorage.getItem("${DEVICE_SESSION_KEY}"));
    device=s&&typeof s.token==="string"&&s.token&&[s.refreshAfter,s.expiresAt,s.graceUntil].every(t=>Number.isFinite(+t)&&+t>=0)&&Math.floor(+s.graceUntil)*1000>Date.now()
  }catch{}
  for(const file of device?${scripts("./device-view")}:${scripts("./dashboard")}){
    const link=document.createElement("link");link.rel="preload";link.as="script";link.href="/_next/"+file;document.head.append(link)
  }})()`;
}

/**
 * The application at /app.
 *
 * It is the real product surface, not a preview of one. The engine underneath
 * it is the same core, the same connectors and the same adapter the command
 * line tool ships, mirrored into this bundle by app/app/engine/sync.mjs, so a
 * reading here and a reading in a terminal cannot disagree.
 *
 * The page itself is deliberately thin. Everything the product does lives
 * inside the dashboard's own views, including where a document comes from, so
 * what is on the screen is one object rather than a page with an application
 * somewhere in it.
 *
 * Two things are rendered here rather than in the dashboard, and both for the
 * same reason: they are static, so they belong on the server. The lockup is
 * handed down as a prop. The splash is plain markup with a CSS animation, so it can
 * paint before a single line of JavaScript has run, which is the only moment
 * it is needed.
 */

/**
 * The launch splash.
 *
 * Invisible in a browser tab: theme.css only gives this element a box inside a
 * display mode of standalone. Launched from a home screen it covers the
 * canvas, in the canvas colour, for as long as it takes the dashboard to
 * mount, and it removes itself three separate ways so it can never be the
 * thing a reader is left looking at. See the note above `.ol-splash`.
 */
function Splash() {
  return (
    <div className="ol-splash" aria-hidden="true">
      <BrandLockup
        markClassName="ol-splash-mark h-12 w-12 flex-none text-brand"
        wordClassName="text-3xl"
      />
    </div>
  );
}

export const generateMetadata = ({ params }: LocaleParams) => appMetadata(params, "/app");

export default function AppPage({ params }: LocaleParams) {
  return (
    <AppMessages page="/app" params={params}>
      {process.env.NODE_ENV === "production" && <script dangerouslySetInnerHTML={{ __html: preloadView() }} />}
      <Splash />
      <main
        id="main"
        className="ol-product-shell ol-shell mx-auto w-full max-w-7xl"
      >
        <AppSurface
          lockup={
            <div className="flex min-w-0 items-center gap-3">
              <BrandLockup
                markClassName="h-7 w-7 flex-none text-brand sm:h-8 sm:w-8"
                wordClassName="ol-product-wordmark text-lg sm:text-xl"
              />
            </div>
          }
        />
      </main>
    </AppMessages>
  );
}
