"use client";

import { useEffect } from "react";
import { useTranslations } from "next-intl";
import { reloadedRecently } from "./register-service-worker";

/* A page left open across a release can ask for a piece that is gone. Loading
   again fixes that by itself, once. Anything that fails twice says so. */
export default function AppError() {
  const t = useTranslations("hub");
  useEffect(() => { if (!reloadedRecently()) window.location.reload(); }, []);
  return (
    <main id="main" className="mx-auto w-full max-w-md px-4 py-8 text-center">
      <p role="alert">{t("loadAgain")}</p>
      <button type="button" className="ol-control ol-control-ghost mt-4" onClick={() => window.location.reload()}>
        {t("syncFailed.retry")}
      </button>
    </main>
  );
}
