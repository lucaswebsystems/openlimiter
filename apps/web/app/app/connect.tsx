"use client";

import { SiteLink } from "@/components/site-link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { buildProviderDirectory, type ProviderDirectoryRow } from "./engine/generated/ui/provider-connect";
import { BandHorizon } from "./horizon";
import { ProviderMark } from "./marks";
import { Button } from "./pieces";
import registry from "./engine/generated/provider-specs.json";
import { primaryDownloadHref, type DesktopPlatform } from "@/lib/downloads";
import { CONNECT_COMMAND, CONNECT_COMMAND_WINDOWS } from "@/lib/onboarding";

const BROWSER_PROVIDER_STATES = {
  claude: "IMPORT_ONLY",
  codex: "IMPORT_ONLY",
  openrouter: "IMPORT_ONLY",
  antigravity: "IMPORT_ONLY",
  "gemini-cli": "IMPORT_ONLY",
  opencode: "IMPORT_ONLY",
  grok: "IMPORT_ONLY",
  kimi: "IMPORT_ONLY",
} as const;

const ready = buildProviderDirectory(registry, { states: BROWSER_PROVIDER_STATES }).filter(
  (row) => row.availability === "ready",
);

function providerMarkCode(row: ProviderDirectoryRow): string {
  return (row.connectorId ?? row.specId).toUpperCase().replaceAll("-", "_");
}

function DirectoryGroup({
  availability,
  label,
  note,
  rows,
  onConnect,
  onManual,
}: {
  availability: ProviderDirectoryRow["availability"];
  label: string;
  note: string;
  rows: readonly ProviderDirectoryRow[];
  onConnect: (row: ProviderDirectoryRow) => void;
  onManual: (row: ProviderDirectoryRow) => void;
}) {
  const directory = useTranslations("hub.directory");
  return (
    <section
      className="ol-directory-group"
      data-availability={availability}
      aria-labelledby={`directory-${availability}`}
    >
      <header className="ol-directory-group-head">
        <div className="ol-directory-group-copy">
          <h3 id={`directory-${availability}`}>{label}</h3>
          <p>{note}</p>
        </div>
        <span className="ol-directory-group-count">{rows.length}</span>
      </header>
      <ul className="ol-directory-list">
        {rows.map((row) => (
          <li
            key={row.key}
            className="ol-directory-row"
            data-access={row.access}
            data-availability={row.availability}
          >
            <div className="ol-directory-identity">
              <span className="ol-provider-mark" data-provider={providerMarkCode(row)}>
                <ProviderMark provider={providerMarkCode(row)} label={row.displayName} />
              </span>
              <span className="ol-directory-name">
                <strong>{row.displayName}</strong>
                <span>{directory(`hint.${row.access}`)}</span>
              </span>
            </div>
            <span className="ol-directory-access" data-access={row.access}>
              {directory(row.access)}
            </span>
            <span className="ol-directory-state" data-tone={row.stateTone}>
              <span aria-hidden="true" />
              {directory(row.state === "IMPORT_ONLY" ? "desktop" : "missing")}
            </span>
            {row.actionLabel !== null && (
              <Button
                tone={row.access === "key" && row.availability === "ready" ? "primary" : "ghost"}
                onClick={() => {
                  if (row.action === "manual") onManual(row);
                  else onConnect(row);
                }}
                className="ol-directory-action"
              >
                {directory(row.state === "NOT_CONFIGURED" ? "scan" : "connect")}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ProviderDirectory({
  onConnect,
  onManual,
  onEnterDemo,
}: {
  onConnect: (row: ProviderDirectoryRow) => void;
  onManual: (row: ProviderDirectoryRow) => void;
  onEnterDemo?: () => void;
}) {
  const directory = useTranslations("hub.directory");
  const controls = useTranslations("hub.controls");

  return (
    <div id="provider-directory" className="ol-provider-directory">
      <DirectoryGroup
        availability="ready"
        label={directory("title")}
        note={directory("note")}
        rows={ready}
        onConnect={onConnect}
        onManual={onManual}
      />
      {onEnterDemo && (
        <div className="ol-directory-demo">
          <span>{directory("preview")}</span>
          <Button tone="ghost" onClick={onEnterDemo}>{controls("demo")}</Button>
        </div>
      )}
    </div>
  );
}

type DetectedPlatform = DesktopPlatform | "unknown";

interface UserAgentData {
  mobile?: boolean;
  platform?: string;
}

const DESKTOP_PLATFORMS: readonly DesktopPlatform[] = ["windows", "macos", "linux"];

function platformFromText(value: string): DetectedPlatform {
  const text = value.toLowerCase();
  if (/(android|iphone|ipad|ipod|mobile|windows phone)/u.test(text)) return "unknown";
  if (text.includes("windows")) return "windows";
  if (text.includes("macintosh") || text.includes("mac os") || text.includes("darwin")) {
    return "macos";
  }
  if (text.includes("linux") || text.includes("x11")) return "linux";
  return "unknown";
}

/** Detect a desktop system without guessing from a mobile browser. */
export function detectDesktopPlatform(): DetectedPlatform {
  if (typeof navigator === "undefined") return "unknown";
  const data = (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData;
  if (data?.mobile === true) return "unknown";
  if (navigator.maxTouchPoints > 1 && /macintosh/iu.test(navigator.userAgent)) return "unknown";
  const reportedPlatform = platformFromText(data?.platform ?? "");
  return reportedPlatform === "unknown"
    ? platformFromText(navigator.userAgent)
    : reportedPlatform;
}

/**
 * Connecting an account, as the browser can honestly offer it.
 *
 * A browser cannot read a command line tool's credential file, cannot see
 * which agent is installed on the machine in front of it, and cannot run a
 * vendor's own login. So this screen does not pretend to: it names every
 * provider the product reads, says in one line where that connection is
 * actually made, and hands over the one command that makes it. The desktop
 * application and the terminal do the work; the hub shows what they synced.
 *
 * The command is a literal rather than a message, the same way a file path or
 * a flag is: it is typed into a shell, so it is identical in every language.
 */

/** Whether the clipboard took the text. A refusal is a state, not an error. */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || navigator.clipboard === undefined) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * One command, with the button that takes it.
 *
 * The button says what happened rather than firing a toast at somebody, and it
 * says it for two seconds, which is long enough to read and short enough that
 * a second copy is never blocked by the answer to the first.
 *
 * A refusal is drawn too. A browser without the clipboard interface, or one
 * whose permission was denied, used to leave the label alone and look like a
 * button that does nothing; instead it says what happened and points at the
 * command, which is selectable as a whole by design.
 */
export function CopyCommand({ command }: { command: string }) {
  const t = useTranslations("hub");
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (state !== "copied") return undefined;
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [state]);

  return (
    <div className="ol-command-block">
      <div className="ol-command">
        {/* Selectable as one word, so the sentence below is a real instruction
            rather than an apology: one click takes the whole command. */}
        <code>{command}</code>
        <Button
          tone="ghost"
          onClick={() => {
            void writeClipboard(command).then((ok) => {
              setState(ok ? "copied" : "failed");
            });
          }}
        >
          <span aria-live="polite">
            {state === "copied" ? t("command.copied") : t("command.copy")}
          </span>
        </Button>
      </div>
      {state === "failed" && (
        <p role="status" aria-live="polite" className="ol-command-note">
          {t("command.failed")}
        </p>
      )}
    </div>
  );
}

/**
 * Every provider the product reads, with the one line that says where.
 *
 * The list is the engine's own directory rather than a second list kept beside
 * it, so a provider that arrives in the connector table arrives here with no
 * edit to this file. Only the rows that are ready are drawn: a roadmap entry
 * is a promise, and a promise does not belong on a screen whose job is to get
 * somebody connected today.
 */
export function ConnectList() {
  const t = useTranslations("hub");
  const [windows, setWindows] = useState(false);
  useEffect(() => setWindows(detectDesktopPlatform() === "windows"), []);

  return (
    <div className="ol-connect">
      <CopyCommand command={windows ? CONNECT_COMMAND_WINDOWS : CONNECT_COMMAND} />
      <ul className="ol-connect-rows">
        {ready.map((row) => (
          <li key={row.key} className="ol-connect-row">
            <span className="ol-provider-mark" data-provider={providerMarkCode(row)}>
              <ProviderMark provider={providerMarkCode(row)} label={row.displayName} />
            </span>
            <span className="ol-connect-name">
              <strong>{row.displayName}</strong>
              {/*
                One sentence, and only the one that is actually true for this
                row. OpenRouter connects by its own OAuth rather than a
                terminal login, so it reads with the key style sentence
                (Configuration carries its real Connect button); every other
                key provider does too; everything else is a subscription read
                through the tool's own login, named so seven rows never say
                the same unnamed sentence.
              */}
              <span>
                {row.access === "key" || row.specId === "openrouter/api"
                  ? t("connect.key")
                  : t("connect.terminal", { tool: row.displayName })}
              </span>
            </span>
          </li>
        ))}
      </ul>
      <p className="text-xs leading-relaxed text-muted">
        {t("connect.noDesktop")}{" "}
        <SiteLink
          href="/download"
          className="focus-ring rounded-sm font-medium text-heading underline decoration-hairline-strong underline-offset-4 hover:decoration-heading"
        >
          {t("connect.getDesktop")}
        </SiteLink>
      </p>
    </div>
  );
}

/** The empty bars view, with the desktop path first and the terminal path second. */
export function BarsEmpty() {
  const t = useTranslations("hub");
  const [detectedPlatform, setDetectedPlatform] = useState<DetectedPlatform>("unknown");
  const [selectedPlatform, setSelectedPlatform] = useState<DesktopPlatform | null>(null);

  useEffect(() => {
    const detected = detectDesktopPlatform();
    setDetectedPlatform(detected);
    setSelectedPlatform(detected === "unknown" ? null : detected);
  }, []);

  const platformName = (platform: DesktopPlatform): string => t(`empty.desktop.platforms.${platform}`);
  const downloads = DESKTOP_PLATFORMS.map((platform) => ({
    platform,
    href: primaryDownloadHref(platform),
    label: t(`empty.desktop.download.${platform}`),
  }));
  const selectedDownload = selectedPlatform === null
    ? null
    : downloads.find((download) => download.platform === selectedPlatform) ?? downloads[0]!;
  const status = selectedPlatform === null
    ? t("empty.desktop.choose")
    : detectedPlatform === selectedPlatform
      ? t("empty.desktop.detected", { system: platformName(selectedPlatform) })
      : t("empty.desktop.selected", { system: platformName(selectedPlatform) });

  return (
    <section className="ol-bars-empty ol-rise">
      <BandHorizon />
      <div className="ol-empty-content">
        <section className="ol-empty-desktop" aria-labelledby="empty-desktop-title">
          <h2 id="empty-desktop-title">{t("empty.desktop.title")}</h2>
          <p className="ol-empty-status" role="status" aria-live="polite" aria-atomic="true">
            {status}
          </p>
          {selectedDownload === null ? (
            <div className="ol-empty-download-grid">
              {downloads.map((download) => (
                <a
                  key={download.platform}
                  href={download.href}
                  className="ol-control ol-control-primary ol-empty-download focus-ring"
                  data-platform={download.platform}
                >
                  {download.label}
                </a>
              ))}
            </div>
          ) : (
            <>
              <div className="ol-empty-download-switch" role="group" aria-label={t("empty.desktop.systemLabel")}>
                {DESKTOP_PLATFORMS.map((platform) => (
                  <button
                    key={platform}
                    type="button"
                    className={`ol-empty-os-option focus-ring${selectedPlatform === platform ? " is-selected" : ""}`}
                    aria-pressed={selectedPlatform === platform}
                    onClick={() => setSelectedPlatform(platform)}
                  >
                    {platformName(platform)}
                  </button>
                ))}
              </div>
              <a
                href={selectedDownload.href}
                className="ol-control ol-control-primary ol-empty-download ol-empty-download-single focus-ring"
                data-platform={selectedDownload.platform}
              >
                {selectedDownload.label}
              </a>
            </>
          )}
          <p>{t("empty.desktop.description")}</p>
        </section>

        <section className="ol-empty-terminal" aria-labelledby="empty-terminal-title">
          <h3 id="empty-terminal-title">{t("empty.terminal.title")}</h3>
          <div className="ol-empty-terminal-switch" role="group" aria-label={t("empty.desktop.systemLabel")}>
            {DESKTOP_PLATFORMS.map((platform) => (
              <button
                key={platform}
                type="button"
                className={`ol-empty-os-option focus-ring${selectedPlatform === platform ? " is-selected" : ""}`}
                aria-pressed={selectedPlatform === platform}
                onClick={() => setSelectedPlatform(platform)}
              >
                {platformName(platform)}
              </button>
            ))}
          </div>
          <div className="ol-empty-terminal-body">
            <div className="ol-empty-terminal-instructions">
              {selectedPlatform === null ? (
                <p>{t("empty.desktop.choose")}</p>
              ) : (
                <p>{t(`empty.terminal.guidance.${selectedPlatform}`)}</p>
              )}
              {selectedPlatform !== null && (
                <p>
                  {t("empty.terminal.requirementBefore")} {" "}
                  <a href="https://nodejs.org/" target="_blank" rel="noreferrer">
                    {t("empty.terminal.nodeLink")}
                  </a>
                  {t("empty.terminal.requirementAfter")}
                </p>
              )}
              <h4>{t("empty.terminal.nextTitle")}</h4>
              <ol>
                <li>{t("empty.terminal.steps.code")}</li>
                <li>{t("empty.terminal.steps.approve")}</li>
                <li>{t("empty.terminal.steps.bars")}</li>
              </ol>
            </div>
            <CopyCommand command={selectedPlatform === "windows" ? CONNECT_COMMAND_WINDOWS : CONNECT_COMMAND} />
          </div>
        </section>
      </div>
    </section>
  );
}
