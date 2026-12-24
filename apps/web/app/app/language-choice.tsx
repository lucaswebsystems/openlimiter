"use client";

import { useLocale, useTranslations } from "next-intl";
import { isLocale, LOCALES, LOCALE_FACES } from "@/i18n/locales";
import { rememberLocale } from "@/lib/locale-choice";

export function LanguageChoice() {
  const t = useTranslations("localeSwitcher");
  const locale = useLocale();
  return (
    <label className="ol-menu-toggle">
      {t("label")}
      <select
        className="focus-ring min-h-10 max-w-full rounded-lg border border-hairline bg-surface px-2"
        value={locale}
        onChange={async event => {
          const choice = event.currentTarget.value;
          if (!isLocale(choice)) return;
          await rememberLocale(choice);
          window.location.reload();
        }}
      >
        {LOCALES.map(code => <option key={code} value={code} lang={code}>{LOCALE_FACES[code].name}</option>)}
      </select>
    </label>
  );
}
