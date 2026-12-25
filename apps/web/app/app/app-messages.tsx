import type { Metadata } from "next";
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";
import type { ReactNode } from "react";
import { pickClientMessages } from "@/components/site-document";
import { LOCALE_FACES } from "@/i18n/locales";
import { pageLocale, type LocaleParams } from "@/i18n/params";
import { TITLE_SUFFIX } from "@/lib/site";

const pages = {
  "/app": ["meta.title", "meta.description"],
  "/app/pair": ["pairPage.setup.noCode.title", "pairPage.setup.noCode.body"],
  "/app/cli": ["cliPage.title", "cliPage.lead"],
  "/app/desktop": ["desktopSignedIn.title", "desktopSignedIn.body"],
  "/app/openrouter/callback": ["cloud.callback.title", "cloud.callback.body"],
} as const;

export async function appMetadata(params: LocaleParams["params"], path: keyof typeof pages): Promise<Metadata> {
  const locale = await pageLocale(params);
  const t = await getTranslations({ locale, namespace: "hub" });
  const [heading, body] = pages[path];
  const title = t(heading);
  const description = t(body);
  return {
    title: title + TITLE_SUFFIX,
    description,
    alternates: { canonical: path },
    openGraph: { type: "website", url: path, siteName: "OpenLimiter", locale: LOCALE_FACES[locale].ogLocale, title, description },
    twitter: { card: "summary_large_image", title, description },
  };
}

type ClientPage = Exclude<keyof typeof pages, "/app/desktop">;

// Keep unrelated flows out of the inline catalog, especially on the phone.
export function appMessagesFor(messages: AbstractIntlMessages, page: ClientPage): AbstractIntlMessages {
  const { hub } = messages;
  if (!hub || typeof hub === "string" || typeof hub.cloud === "string") throw new Error("Missing app messages");
  if (page === "/app/cli") return pickClientMessages(messages, ["signIn", ["hub", "cliPage", "syncFailed"]]);
  if (page === "/app/openrouter/callback") return { hub: { cloud: { callback: hub.cloud.callback, unconfirmed: hub.cloud.unconfirmed } } };

  const pair = page === "/app/pair";
  const shared = pickClientMessages(messages, [
    "localeSwitcher", "proFeatures", pair ? ["proPortal", "plan", "upgrade"] : ["proPortal", "upgrade"],
    ["desktopReadings", "moneyOf", "noReading", "used", "resetsIn", "usedValue", "resetsInValue"],
  ]);
  const omit = pair
    ? ["alerts", "alertsGate", "providers", "syncedSpend", "menu", "command", "empty", "connect", "onboarding", "phone", "cli", "device", "controls"]
    : ["phoneSettings", "phoneInstall"];
  const copy = Object.fromEntries(Object.entries(hub).filter(([key]) =>
    !["meta", "cliPage", "desktopSignedIn", "loadAgain", ...omit].includes(key)));
  if (pair) {
    copy.cloud = pickClientMessages(hub, [["cloud", "fresh", "stale", "observationAge", "observationUnknown", "stateAnnouncement", "status"]]).cloud;
    copy.trial = pickClientMessages(hub, [["trial", "start", "free"]]).trial;
    return { ...shared, hub: copy };
  }
  copy.cloud = Object.fromEntries(Object.entries(hub.cloud).filter(([key]) => key !== "callback"));
  copy.pairPage = pickClientMessages(hub, [["pairPage", "revoked", "offline", "bars", "justNow", "oneMinute"]]).pairPage;
  return { ...shared, ...pickClientMessages(messages, ["signIn", ["common", "theme", "demoData"]]), hub: copy };
}

export async function AppMessages({ page, params, children }: LocaleParams & { page: ClientPage; children: ReactNode }) {
  const locale = await pageLocale(params);
  const messages = appMessagesFor(await getMessages({ locale }), page);
  return <NextIntlClientProvider locale={locale} messages={messages}>{children}</NextIntlClientProvider>;
}
