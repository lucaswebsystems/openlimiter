import { useTranslations } from "next-intl";
import type { ComponentProps, ReactNode } from "react";
import { SiteLink } from "./site-link";
import { reveal } from "@/lib/motion";

/**
 * The small shared vocabulary the whole site is built from.
 *
 * The metrics here are measured, not chosen. A button is 38 pixels tall with an
 * 8 pixel radius, 16 pixels of horizontal padding and 14 pixel medium text; the
 * primary carries a transparent border purely so it lines up with the ghost,
 * which carries a real one. A card has a 12 pixel radius and a hairline border.
 * Every colour is a token, so both themes follow.
 */

/**
 * The one content column on the site.
 *
 * Every band on every page renders inside this and nothing else: the header,
 * the hero, the product frame, each home page section, the documentation
 * layout and the footer. That is the whole width system, and it is deliberate
 * rather than incidental, so no section can end up narrower than the one above
 * it and no horizontal row can be clipped by a container its siblings do not
 * share. At 1440 it measures 1152 pixels with a 144 pixel gutter each side.
 *
 * A row that is meant to run wider than the text, such as the sliding strip,
 * cancels this padding with FULL_BLEED rather than inventing its own width.
 */
export const SHELL = "mx-auto w-full max-w-7xl px-6 md:px-12 lg:px-16";

/**
 * Cancels exactly the padding SHELL applies, so a child spans the full column
 * and no more. The negative margins mirror SHELL's padding step for step.
 */
export const FULL_BLEED = "-mx-6 md:-mx-12 lg:-mx-16";

/**
 * Breaks out of SHELL entirely and spans the whole viewport, edge to edge.
 * SHELL is a centred max width column, so cancelling its padding still leaves
 * a strip stopping at the column edge on any screen wider than the column,
 * with dead gutters either side. A sliding row wants the viewport, not the
 * column: centre it on the column, then stretch it a full screen wide. The
 * body already clips horizontal overflow, so the breakout cannot cause a
 * sideways scrollbar.
 */
export const VIEWPORT_BLEED = "relative left-1/2 w-screen -translate-x-1/2";

/**
 * The GitHub mark, the Invertocat silhouette, on currentColor.
 *
 * The path is the one in public/marks/github-mark.svg, inlined so it takes
 * the colour of whatever it sits in and never waits on a request; a test
 * fails the build if the two drift. It is drawn at 16 pixels in the chrome
 * and at 20 on the sign in, above the minimum GitHub asks for, and it is
 * never recoloured beyond black or white.
 */
export function GitHubMark({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={`${className} flex-none fill-current`} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z" />
    </svg>
  );
}

/**
 * Google's G, served as the file Google publishes rather than redrawn here.
 *
 * It keeps its own four colours because a provider mark is used unmodified,
 * and it stays out of this file so no brand colour is ever written as a
 * literal in a component. See public/marks/google-g.svg.
 */
export function GoogleMark({ className = "h-4 w-4" }: { className?: string }) {
  /* eslint-disable-next-line @next/next/no-img-element -- a brand mark served
     verbatim, at its intrinsic size, with no optimisation pass over it. */
  return <img src="/marks/google-g.svg" alt="" aria-hidden="true" className={`${className} flex-none`} />;
}

/**
 * Microsoft's four squares, reproduced unmodified.
 *
 * Drawn here rather than fetched, because four rectangles are smaller than the
 * request that would carry them, and each one takes its colour from a token in
 * app/globals.css rather than from a literal in this file. The mark is never
 * recoloured, never rotated and never set below 16 pixels, which is the floor
 * Microsoft's own guidance names; it is drawn at 20 on the sign in card.
 */
export function MicrosoftMark({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={`${className} flex-none`} viewBox="0 0 21 21" aria-hidden="true">
      <path fill="var(--ol-provider-microsoft-red)" d="M0 0h10v10H0z" />
      <path fill="var(--ol-provider-microsoft-green)" d="M11 0h10v10H11z" />
      <path fill="var(--ol-provider-microsoft-blue)" d="M0 11h10v10H0z" />
      <path fill="var(--ol-provider-microsoft-yellow)" d="M11 11h10v10H11z" />
    </svg>
  );
}

const buttonBase =
  "lift-sm focus-ring inline-flex items-center justify-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60";

const buttonTone = {
  primary: "border-transparent bg-solid text-on-solid hover:bg-solid-hover",
  /* The edge is the boundary token, not the strong hairline: a ghost button
     has nothing but its edge to be found by, and the hairline measured under
     the 3:1 WCAG 1.4.11 asks of it. */
  ghost:
    "border-control-border bg-transparent text-heading hover:border-heading hover:bg-surface",
  /* A real surface fill for a button that sits on footage: a ghost outline
     over a moving picture is whatever the frame behind it says it is, so the
     fold's secondary controls are solid. Same border, same metrics, one
     property apart from the ghost. */
  solid: "border-hairline-strong bg-surface text-heading hover:border-heading hover:bg-raised",
  quiet: "border-transparent text-muted hover:text-heading",
  /* The one accent control. It is the trial and the offer, and nothing else:
     the product's blue means "this is the thing to press" and stops meaning it
     the moment two buttons on a page wear it. Same metrics as every tone here,
     one property apart, so the rows still line up. It wears the mark blue,
     because a white label on the brand blue measures 3.75:1 and on the mark
     blue 4.8:1 (6.2:1 on its hover). */
  accent: "border-transparent bg-primary text-on-primary hover:bg-primary-hover",
  /* The one press that cannot be taken back. */
  danger: "border-transparent bg-band-red-fill text-canvas hover:opacity-90",
} as const;

export type ButtonTone = keyof typeof buttonTone;

/**
 * A button that is pressed rather than followed.
 *
 * The same metrics and tones as ButtonLink, as an element that does something
 * on this page: a sign in, a checkout, a revoke. Every pressable control on
 * the site outside the dashboard's own engine views uses this, so a filled
 * button and a ghost one line up on a row wherever they meet.
 */
export type ButtonProps = ComponentProps<"button"> & { tone?: ButtonTone };

export function Button({ tone = "ghost", className = "", type = "button", children, ...rest }: ButtonProps) {
  return (
    <button type={type} className={`${buttonBase} pointer-coarse:min-h-control-touch ${buttonTone[tone]} ${className}`} {...rest}>
      {children}
    </button>
  );
}

/**
 * The one switch, for a state that applies the moment it moves.
 *
 * It is a button carrying the switch role rather than a checkbox, because a
 * checkbox is a value inside a form waiting to be submitted and this is not
 * one: nothing here has a Save. The label is part of the control, so the whole
 * row is the target, which is what a thumb on a phone needs. Its shape lives
 * in app/globals.css beside the other shared primitives.
 */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
  className = "",
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`ol-switch focus-ring rounded-lg ${className}`}
    >
      <span>{label}</span>
      <span aria-hidden="true" className="ol-switch-track">
        <span className="ol-switch-thumb" />
      </span>
    </button>
  );
}

/** The one text field, at the button's own radius and border. */
export const FIELD =
  "focus-ring w-full rounded-lg border border-control-border bg-canvas px-4 py-3 text-sm text-body placeholder:text-muted disabled:cursor-not-allowed disabled:opacity-60";

/**
 * A button that is a link.
 *
 * IT ROUTES INTERNAL DESTINATIONS THROUGH SiteLink
 * ------------------------------------------------
 * It used to render a bare `<a href>` for every destination, which was right
 * when the site had one language. It is not right now: an internal `<a href>`
 * loses the locale, so a Portuguese page's download button would send the reader
 * back to the English page. Rather than fixing that at every call site, and
 * missing one, the decision is made here once: an address off this site keeps its
 * anchor, its target and its `rel`, and everything else goes through the link
 * component that knows the prefix rule.
 */
export function ButtonLink({
  href,
  tone = "ghost",
  external = false,
  className = "",
  label,
  children,
}: {
  href: string;
  tone?: ButtonTone;
  external?: boolean;
  className?: string;
  /** Accessible name, for the icon only buttons that have no text. */
  label?: string;
  children: ReactNode;
}) {
  const naming = label === undefined ? {} : { "aria-label": label, title: label };
  const classes = `${buttonBase} ${buttonTone[tone]} ${className}`;

  if (external) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        {...naming}
        className={classes}
      >
        {children}
      </a>
    );
  }

  return (
    <SiteLink href={href} {...naming} className={classes}>
      {children}
    </SiteLink>
  );
}

/**
 * A square ghost button holding one 20 pixel icon. Same height and radius as
 * the text buttons beside it, 12 pixels of horizontal padding instead of 16.
 *
 * It carries the same `external` switch as `ButtonLink`, and for the same
 * reason: a destination off this site opens in its own tab, with `noopener`
 * and `noreferrer` on it.
 */
export function IconButtonLink({
  href,
  label,
  external = false,
  solid = false,
  children,
}: {
  href: string;
  /** Always required here: the control carries no visible text. */
  label: string;
  external?: boolean;
  /** The fold's rule: on footage the button is a surface fill, not a ghost. */
  solid?: boolean;
  children: ReactNode;
}) {
  const fill = solid
    ? "bg-surface hover:border-heading hover:bg-raised"
    : "bg-transparent hover:border-heading hover:bg-surface";
  const classes = `lift-sm focus-ring inline-flex items-center justify-center rounded-lg border border-hairline-strong px-3 py-2 text-heading ${fill}`;

  /* Same rule as ButtonLink: off site keeps the anchor, on site goes through the
     component that knows about locales. */
  if (external) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={label}
        title={label}
        className={classes}
      >
        {children}
      </a>
    );
  }

  return (
    <SiteLink href={href} aria-label={label} title={label} className={classes}>
      {children}
    </SiteLink>
  );
}

const chipTone = {
  neutral: "border-hairline bg-surface text-muted",
  strong: "border-hairline bg-raised text-heading",
  accent: "border-accent-subtle bg-accent-subtle text-accent",
} as const;

export type ChipTone = keyof typeof chipTone;

const chipDotTone = {
  neutral: "bg-muted",
  strong: "bg-heading",
  accent: "bg-accent-solid",
} as const;

export function Chip({
  tone = "neutral",
  dot = false,
  className = "",
  children,
}: {
  tone?: ChipTone;
  /** A filled dot in front of the label, for a chip that states a state. */
  dot?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${chipTone[tone]} ${className}`}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 flex-none rounded-full ${chipDotTone[tone]}`}
        />
      )}
      {children}
    </span>
  );
}

/**
 * The smallest chip on the site, and the only one that carries mono type: a
 * command, a file name or a schema key set as a real object rather than as
 * bare text drifting against a card edge. It truncates rather than wraps, so a
 * long command shortens instead of pushing a card out of shape.
 */
export function CodeChip({ className = "", children }: { className?: string; children: ReactNode }) {
  return (
    <span
      className={`inline-flex max-w-full items-center truncate rounded-md border border-hairline bg-code px-2 py-1 font-mono text-2xs leading-4 text-soft ${className}`}
    >
      {children}
    </span>
  );
}

/**
 * A leading glyph in a tinted square. One size, one radius, one tint, so every
 * icon on the site sits in the same object and a grid of them reads as a set.
 * The accent pairing measures 8.06:1 in dark and 5.23:1 in light, well past the
 * 3:1 a non text graphic has to clear.
 */
export function IconChip({
  tone = "accent",
  className = "",
  children,
}: {
  tone?: "accent" | "neutral";
  className?: string;
  children: ReactNode;
}) {
  const tint =
    tone === "accent"
      ? "border-accent-subtle bg-accent-subtle text-accent"
      : "border-hairline bg-raised text-soft";
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-9 w-9 flex-none items-center justify-center rounded-lg border ${tint} ${className}`}
    >
      {children}
    </span>
  );
}

/**
 * A section that wants to read as one object rather than as loose cards on the
 * canvas: a raised panel with a hairline that fades in from both ends, which
 * is the one gradient on this site and is drawn from a token rather than from
 * a colour. Used where a band of the page would otherwise sit on bare canvas
 * with nothing but text holding it together.
 */
export function SectionPanel({
  className = "",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={`elev-1 relative overflow-hidden rounded-2xl border border-hairline bg-surface p-6 md:p-8 ${className}`}
    >
      <span aria-hidden="true" className="hairline-sheen" />
      {children}
    </div>
  );
}

/**
 * Every synthetic visual on this site carries one of these. Nothing on the page
 * is a reading from a real account.
 */
export function DemoDataChip() {
  const t = useTranslations("common");

  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-hairline bg-raised px-2 py-1 font-mono text-2xs uppercase tracking-wider text-muted">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent-solid" />
      {t("demoData")}
    </span>
  );
}

/**
 * The heading block that opens every section, at the reference's exact rhythm:
 * a 30 pixel medium heading, an optional status chip on the same line, a 16
 * pixel muted lead across the section wrapper, and 48 pixels of air underneath.
 */
export function SectionHeading({
  id,
  title,
  lead,
  status,
}: {
  id?: string;
  title: string;
  lead?: string;
  status?: string;
}) {
  return (
    <div className="mb-12 text-center" {...reveal}>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <h2 id={id} className="text-3xl font-medium text-heading">
          {title}
        </h2>
        {status !== undefined && (
          <Chip tone="accent" dot className="uppercase tracking-wider">
            {status}
          </Chip>
        )}
      </div>
      {lead !== undefined && (
        <p className="mt-2 w-full text-base text-muted [text-wrap:balance]">{lead}</p>
      )}
    </div>
  );
}

/**
 * A plain content card. One radius, one border, one fill, one hover response,
 * used by every grid on the site so nothing drifts.
 */
export function Card({
  className = "",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`${CARD} ${className}`} {...reveal}>
      {children}
    </div>
  );
}

/**
 * The card surface as a class, for the places that need the element itself to
 * be a link or a grid child rather than a wrapper.
 */
export const CARD =
  "lift elev-1 rounded-xl border border-hairline bg-surface px-5 py-4 hover:border-hairline-strong hover:bg-raised";
