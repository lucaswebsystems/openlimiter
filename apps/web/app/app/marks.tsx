"use client";

import { useId } from "react";
import type { ProviderCode } from "./engine";
import { providerMarkMarkup } from "./engine/generated/ui/provider-row";

/**
 * The mark of a tool in the web app: the same drawing the desktop window, the
 * phone and the shared row use, from packages/ui/src/marks. A tool that has no
 * mark shows its initials.
 */
export function ProviderMark({ provider, label }: { provider: string; label?: string }) {
  const copy = useId().replaceAll(":", "");
  const drawn = providerMarkMarkup(provider as ProviderCode, copy);
  if (drawn !== "") {
    return <span className="contents" dangerouslySetInnerHTML={{ __html: drawn }} />;
  }
  const initials = (label ?? provider)
    .replace(/\([^)]*\)/gu, "")
    .split(/[\s/]+/u)
    .filter((word) => word !== "")
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join("");
  return (
    <span className="h-5 w-5 ol-provider-initials" aria-hidden="true">
      {initials || "AI"}
    </span>
  );
}
