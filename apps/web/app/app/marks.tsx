"use client";

import { KILOCODE_PATH } from "./engine/generated/ui/provider-row";
import {
  ClaudeMark,
  CodexMark,
  GeminiMark,
  AntigravityMark,
  KimiMark,
  ManualMark,
  OpenCodeMark,
  OpenRouterMark,
  XaiMark,
} from "@/components/tool-marks";

/**
 * The provider marks the dashboard draws.
 *
 * These are the site's own marks, imported rather than copied, so the row of
 * glyphs on the home page and the tile on a provider card are the same artwork
 * from the same file. That file carries the provenance: the path data is Simple
 * Icons, published under CC0 1.0, reproduced verbatim and drawn in
 * `currentColor`, so nothing is fetched at runtime and no brand colour appears.
 * Where Simple Icons ships no mark, its `InitialMark` lettered tile stands in,
 * which is why Codex is a tile rather than a logo.
 *
 * This module used to hold six geometric stand ins drawn out of lines and
 * circles. They were honest but they were not the product's marks, and having
 * a second set meant the dashboard and the marketing pages could drift. The
 * only mapping left here is which provider code gets which mark.
 */

const MARKS: Record<
  string,
  (props: { className?: string }) => React.ReactNode
> = {
  CLAUDE: ClaudeMark,
  OPENROUTER: OpenRouterMark,
  /* Simple Icons ships no OpenAI mark, so this is the lettered tile. */
  CODEX: CodexMark,
  ANTIGRAVITY: AntigravityMark,
  /* Gemini CLI keeps Gemini's own spark rather than the generic Google G. */
  GEMINI_CLI: GeminiMark,
  OPENCODE: OpenCodeMark,
  KILOCODE: ({ className }) => (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d={KILOCODE_PATH} />
    </svg>
  ),
  GROK: XaiMark,
  KIMI: KimiMark,
  /* Not a company at all: manual entry is a person writing a number down. */
  MANUAL: ManualMark,
};

export function ProviderMark({
  provider,
  label,
  className = "h-5 w-5",
}: {
  provider: string;
  label?: string;
  className?: string;
}) {
  const Drawn = MARKS[provider];
  if (Drawn === undefined) {
    const initials = (label ?? provider)
      .replace(/\([^)]*\)/gu, "")
      .split(/[\s/]+/u)
      .filter((word) => word !== "")
      .slice(0, 2)
      .map((word) => word.charAt(0).toUpperCase())
      .join("");
    return (
      <span className={`${className} ol-provider-initials`} aria-hidden="true">
        {initials || "AI"}
      </span>
    );
  }
  return <Drawn className={className} />;
}
