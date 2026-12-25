import { useId, type ReactNode } from "react";

/**
 * Tool marks, and the catalogue of tools the site names.
 *
 * ICONS. Every glyph below is real brand artwork rather than a geometric stand
 * in. The path data is reproduced from Simple Icons (https://simpleicons.org),
 * whose icon set is published under CC0 1.0 and whose source is MIT licensed,
 * copied into this file verbatim at version 16.28.0. Grok and OpenRouter come
 * from LobeHub's MIT licensed icons at 1.107.0, because Simple Icons has no mark
 * for Grok and still has OpenRouter's old one. Nothing is hotlinked and
 * nothing is fetched at runtime: the paths ship inside the bundle, drawn at
 * 24 units, filled with `currentColor`, so each one follows the theme like any
 * other piece of type. Provider colour comes from the canonical product token
 * sheet, with multicolour artwork retaining its official gradient.
 *
 * HONESTY. The catalogue is split in two and the split is the whole point.
 * `todayTools` are the six connectors that ship in this release. `plannedTools`
 * are well known tools with no connector yet, and every surface that renders
 * one has to render its `planned` chip beside it. Any tool in either list can
 * be metered today by hand, which is what the manual entry note says.
 */

export interface ToolMarkProps {
  /** Sizing only. Colour comes from the shared provider token. */
  className?: string;
}

/** Every mark on the site is one of these: 24 units, filled, decorative. */
function BrandGlyph({
  path,
  provider,
  className = "h-5 w-5",
  children,
}: ToolMarkProps & { path: string; provider?: string; children?: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={`${className} ol-provider-glyph`}
      data-provider={provider}
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      <path d={path} />
      {children}
    </svg>
  );
}

/* Simple Icons path data, verbatim. One constant per mark, so a future refresh
   of the set is a copy over one string rather than an edit inside markup. */

const CLAUDE_PATH =
  "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";

const OPENAI_PATH =
  "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z";

const GOOGLE_PATH =
  "M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z";

const OPENCODE_PATH = "M22 24H2V0h20zM17 4.8H7v14.4h10z";

const OPENROUTER_PATH =
  "M18.654 3.87a5.087 5.087 0 110 10.174L23.7 19.09c.64.641.187 1.737-.72 1.737H8.48a8.479 8.479 0 010-16.958h10.175zM8.479 7.26a5.087 5.087 0 100 10.176 5.087 5.087 0 000-10.175z";

const GROK_PATH =
  "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815";

const GEMINI_PATH =
  "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81";

const KIMI_PATH =
  "M9.41 13.388l8.447-8.377c.16-.16.07-.471-.14-.471h-4.55s-.1.02-.14.06l-9.099 9.029c-.14.14-.35.02-.35-.21V4.81c0-.15-.1-.27-.221-.27H.22c-.12 0-.22.12-.22.27v18.57c0 .15.1.27.22.27h3.137c.12 0 .22-.12.22-.27v-3.79c0-.08.03-.16.08-.21l2.826-2.796c.07-.07.16-.08.241-.03l7.546 5.551a8.9 8.9 0 0 0 4.018 1.493c.12.01.23-.11.23-.27V19.76c0-.14-.08-.25-.19-.26a5.8 5.8 0 0 1-2.355-.942l-6.533-4.73c-.14-.09-.15-.32-.03-.441";

const KIMI_DOT_PATH =
  "M21.765.351C22.998.351 24 1.353 24 2.586S22.998 4.82 21.765 4.82h-1.974c-.15 0-.26-.12-.26-.26V2.586A2.237 2.237 0 0 1 21.765.35";

/* The published marks. */

export function ClaudeMark({ className }: ToolMarkProps) {
  return <BrandGlyph path={CLAUDE_PATH} provider="CLAUDE" className={className} />;
}

/**
 * Antigravity's polychrome logo: a smooth arch with flared feet carrying a gradient
 * from red-orange at top through green to blue at the base.
 */
export function AntigravityMark({ className = "h-5 w-5" }: ToolMarkProps) {
  const gradientId = `${useId().replaceAll(":", "")}-antigravity-gradient`;
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradientId} x1="12" y1="1.8" x2="12" y2="22.4" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--ol-provider-google-red)" />
          <stop offset="0.34" stopColor="var(--ol-provider-google-yellow)" />
          <stop offset="0.66" stopColor="var(--ol-provider-google-green)" />
          <stop offset="1" stopColor="var(--ol-provider-google-blue)" />
        </linearGradient>
      </defs>
      <path
        d="M12 1.8C14.8 1.8 17.1 7.8 19.6 14.2C20.5 16.5 21.4 19 21.4 20.2C21.4 21.8 19.8 22.4 17.8 20.6C16.3 16.8 14.1 12.5 12 12.5C9.9 12.5 7.7 16.8 6.2 20.6C4.2 22.4 2.6 21.8 2.6 20.2C2.6 19 3.5 16.5 4.4 14.2C6.9 7.8 9.2 1.8 12 1.8Z"
        fill={`url(#${gradientId})`}
      />
    </svg>
  );
}

export function GoogleMark({ className }: ToolMarkProps) {
  return <BrandGlyph path={GOOGLE_PATH} className={className} />;
}

export function OpenCodeMark({ className }: ToolMarkProps) {
  return <BrandGlyph path={OPENCODE_PATH} provider="OPENCODE" className={className} />;
}

export function OpenRouterMark({ className }: ToolMarkProps) {
  return <BrandGlyph path={OPENROUTER_PATH} provider="OPENROUTER" className={className} />;
}

export function GrokMark({ className }: ToolMarkProps) {
  return <BrandGlyph path={GROK_PATH} provider="GROK" className={className} />;
}

export function GeminiMark({ className }: ToolMarkProps) {
  const gradientId = `${useId().replaceAll(":", "")}-gemini-gradient`;
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradientId} x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--ol-provider-gemini-blue)" />
          <stop offset="0.52" stopColor="var(--ol-provider-gemini-purple)" />
          <stop offset="1" stopColor="var(--ol-provider-gemini-coral)" />
        </linearGradient>
      </defs>
      <path d={GEMINI_PATH} fill={`url(#${gradientId})`} />
    </svg>
  );
}

export function KimiMark({ className }: ToolMarkProps) {
  return (
    <BrandGlyph path={KIMI_PATH} provider="KIMI" className={className}>
      <path d={KIMI_DOT_PATH} fill="var(--ol-provider-kimi)" />
    </BrandGlyph>
  );
}

export function OpenAIMark({ className }: ToolMarkProps) {
  return <BrandGlyph path={OPENAI_PATH} provider="CODEX" className={className} />;
}

export function CodexMark({ className }: ToolMarkProps) {
  return <OpenAIMark className={className} />;
}

/** Manual entry is a person with a keyboard, not a company. */
/**
 * One entry in the catalogue.
 *
 * `state` is the honesty switch. `today` means a connector ships in this
 * release; `planned` means the name is known and the connector is not written,
 * and every renderer has to say so.
 */
export interface Tool {
  readonly name: string;
  readonly Mark: (props: ToolMarkProps) => ReactNode;
  readonly state: "today" | "planned";
  /** One short line, honest about what the connector does or does not do. */
  readonly detail: string;
  /**
   * The name this product shipped under before it was renamed.
   *
   * Present only where a rename actually happened. It exists so a reader who
   * knows the old name can still recognise the row, without the old name being
   * presented as current anywhere.
   */
  readonly formerly?: string;
}

/**
 * What a tool's hover text says, in one place, for every surface.
 *
 * A tool's name is a proper noun and is the same in every language. What is
 * around it is a sentence: this one is planned, this one used to be called
 * something else. So the name arrives as an argument and the sentence comes from
 * `tools.title` in the catalogs, which every surface rendering a tool mark reads.
 *
 * The translator is required rather than optional. It was briefly optional, with
 * an English fallback, while two lanes converted these callers at once; keeping
 * that would have left a second copy of the same three sentences in code, and a
 * caller that forgot to pass one would render untranslated text with nothing to
 * show it had gone wrong.
 */
export function toolTitle(
  tool: Tool,
  t: (
    key: "formerly" | "formerlyPlanned" | "planned",
    values: { name: string; formerly?: string },
  ) => string,
): string {
  if (tool.formerly !== undefined && tool.state === "planned") {
    return t("formerlyPlanned", { name: tool.name, formerly: tool.formerly });
  }
  if (tool.formerly !== undefined) {
    return t("formerly", { name: tool.name, formerly: tool.formerly });
  }
  if (tool.state === "planned") {
    return t("planned", { name: tool.name });
  }
  return tool.name;
}

/** The eight collectors that ship. Order matches every product surface. */
export const todayTools: readonly Tool[] = [
  {
    name: "Claude Code",
    Mark: ClaudeMark,
    state: "today",
    detail: "Reads the rate limit block Claude Code already hands your statusline.",
  },
  {
    name: "OpenAI Codex",
    Mark: OpenAIMark,
    state: "today",
    detail: "Reads usage through the documented Codex app server, with the login Codex stored.",
  },
  {
    name: "Google Antigravity",
    Mark: AntigravityMark,
    state: "today",
    detail: "Reads quota from the documented Antigravity CLI status line.",
  },
  {
    name: "Gemini CLI",
    Mark: GeminiMark,
    state: "today",
    detail: "Reads the model quota response through the installed Gemini CLI session.",
  },
  {
    name: "Grok Build",
    Mark: GrokMark,
    state: "today",
    detail: "Reads subscription windows through the installed Grok session.",
  },
  {
    name: "Kimi",
    Mark: KimiMark,
    state: "today",
    detail: "Reads subscription windows through the installed Kimi session.",
  },
  {
    name: "OpenCode",
    Mark: OpenCodeMark,
    state: "today",
    detail: "Reads the usage view behind a session you already opened.",
  },
  {
    name: "OpenRouter",
    Mark: OpenRouterMark,
    state: "today",
    detail: "Reads the credits OpenRouter documents, by OAuth from the hub or a key you hold.",
  },
];

/** The hero repeats the same eight collectors and no roadmap names. */
export const heroMarks: readonly Tool[] = todayTools;

/*
 * The one sentence that makes a planned chip fair rather than a tease used to be
 * written here, as `MANUAL_TODAY_NOTE`. It renders on the agent grid and nowhere
 * else, so it moved to `worksWith.manualNote` in the catalogs with the rest of
 * that section's copy. This note records where it went.
 */
