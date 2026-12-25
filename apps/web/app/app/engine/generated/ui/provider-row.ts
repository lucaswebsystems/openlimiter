/**
 * Generated file. Do not edit.
 *
 * Mirrored verbatim from the package source by app/app/engine/sync.mjs.
 * Only import specifiers were rewritten. Edit the package instead, then run
 * the script again.
 */
import {
  dedupeFailures,
  failureSentence,
  floorFixed,
  freshness,
  providerMeterLabel as sharedProviderMeterLabel,
  LOGIN_TOOL_NAMES,
  providerMeterPresentation,
  providerMeterRank,
  isSnapshotDisplayEligible,
  PROVIDER_CODES,
  type ProviderCode,
  type ProviderFailure,
  type Snapshot,
  type SnapshotPrecision,
  type SnapshotSource,
  type SnapshotState,
} from "../core";
import { PROVIDER_RECOGNITION_CODES } from "./provider-connect";

const recognizedProviders = PROVIDER_RECOGNITION_CODES.filter(
  (code): code is ProviderCode => PROVIDER_CODES.some(provider => provider === code),
);

// Home and Connections consume the same projection as the native Rail and tray.
export { projectSnapshots, freshnessPolicy, fixKind } from "../core";

export type HeadroomTone = "ok" | "watch" | "high" | "critical" | "none";

export interface ProviderWindowView {
  key: string;
  label: string;
  state: SnapshotState;
  stateLabel: string;
  tone: HeadroomTone;
  metricKind: "percent" | "bounded_spend" | "unbounded_spend" | "balance" | "availability";
  usedPercent: number | null;
  readout: string;
  detail: string;
  resetLabel: string | null;
  accessibleLabel: string;
  updatedLabel: string | null;
}

export interface ProviderAccountRowView {
  key: string;
  provider: ProviderCode;
  providerLabel: string;
  accountId: string | null;
  accountLabel: string;
  showAccountLabel: boolean;
  sourceLabel: string | null;
  windows: readonly ProviderWindowView[];
  fallback: {
    kind: "not_found" | "manual_entry";
    title: string;
    detail: string;
  } | null;
  failure: string | null;
  demo: boolean;
}

export interface ProviderRowOptions {
  demo?: boolean;
  providers?: readonly ProviderCode[];
  accountLabel?: (accountId: string | null, count: number) => string;
  updatedLabel?: (observedAt: string) => string | null;
  meterLabel?: (code: string, provider: ProviderCode) => string | undefined;
  presentationText?: (
    key: "noKeyCap" | "keyNoSpendingCap" | "unavailableScope" |
      "managementKeyRequired" | "creditsBalance" | "accountBalanceDetail" |
      "balance" | "percentUsed" | "unlimitedCredits" |
      "creditBalanceLimitNotReported",
    values?: Record<string, string>,
  ) => string;
}

const PROVIDER_NAMES: Record<ProviderCode | "DEEPSEEK", string> = {
  CLAUDE: "Claude",
  OPENROUTER: "OpenRouter",
  CODEX: "Codex",
  ANTIGRAVITY: "Antigravity",
  GEMINI_CLI: "Gemini CLI",
  OPENCODE: "OpenCode",
  GROK: "Grok weekly usage across Grok products",
  KIMI: "Kimi",
  DEEPSEEK: "DeepSeek",
  CURSOR: "Cursor",
  ...LOGIN_TOOL_NAMES,
  MANUAL: "Manual",
};

const PROVIDER_MARKS: Record<ProviderCode | "DEEPSEEK", string> = {
  CURSOR:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"/></svg>',
  HERMES:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="5.2" fill="#fff"/><path fill="#000" fill-rule="evenodd" d="M5.9 12.8c.2 0 .3.1.4.2l.1.1-.1.1-.3-.3-.1-.1zm2.5-3.4l.6 0a.5.5 0 0 1 .1 0l.6.2.1.1a9.2 9.2 0 0 1-.3-.1l-.3-.1-.3 0 .6.1.8.5.1.1.1 0 .3 0-.1.1.2 0-.3.2.1.1-.2.1c0 .1 0 .2-.3.3l.1 0-.2.1 0 .1h-.2l0 .1-.3 0 0 .1-.1 0-.2 0-.1 0c-.2.1-.2.1-.3 0l-.1 0-.2 0-.2-.1-.1 0c0-.2-.2-.1-.3-.2l.1-.1a.5.5 0 0 1 .1.1l.5.1.6 0c.3-.1.6-.2.7-.4l.2-.2-.1-.1a1.4 1.4 0 0 0-.3-.2l-.2.2 0 .1c.1.1.1.1 0 .2a1.4 1.4 0 0 1-.2.2.5.5 0 0 1-.6 0 1.4 1.4 0 0 1-.2-.2l0-.2c-.2-.1-.1-.2-.1-.4l.1-.1-.1 0a.9.9 0 0 0-.4.4l-.1 0 0-.1h-.1l0-.1a14.8 14.8 0 0 0 0-.1l.1-.3-.1.1-.1 0 0-.1c.2-.2.3-.4.6-.5zM8.1 10.8l0-.1 0 .1zM12 0l.7 0 .7.1 1.2.2 1.3.6a7.3 7.3 0 0 1 3 2.6l.7 1.5.7 1.7.4 2 .3 1.5.5 2.1.6 2.4.3 1.1.3 1.3 0 .9a7.6 7.6 0 0 1 0 .9l-.2 1.2a5 5 0 0 1-.9 1.6l-.2.2.1 0 .1-.1.5-.5c.4-.4.7-.9 1-1.5a3.6 3.6 0 0 0 .3-1.7c0-.4-.1-.8-.3-1.2l0-.1.1 0 .3.4c.3.5.5 1.1.5 1.7a3.8 3.8 0 0 1-.5 1.9c-.3.7-.9 1.2-1.5 1.5l-.6.3-.3.4a.5.5 0 0 0 0 .4.4.4 0 0 1 0 .2l-.2.1-.1-.1a1.2 1.2 0 0 1-.1-.2l-.3-.9a3.9 3.9 0 0 0-.7-.9 2.1 2.1 0 0 0-.9-.5 4.1 4.1 0 0 0-.7-.2l-.2 0 .5.2c.4.2.8.5 1.2.8l.8.8.2.5.1.4-.1.2-.1-.1a.5.5 0 0 1-.1-.1l-.1-.2a7.3 7.3 0 0 0-1.4-1.7l-.6-.3c-.3-.1-.7-.2-1.1-.2l-.6.1a1.6 1.6 0 0 0-.8.3 5.1 5.1 0 0 0-.8.7l-1 1-.3.6a5.2 5.2 0 0 0 0 0 .1.1 0 0 1-.1.1h-.3l-.1-.1.1-.3.4-.9.1-.1 0 .1c.3-.4.6-.8 1-1.1l.9-.6a.2.2 0 0 0-.1 0l-.5.2-1.1.5-.4.4a7.3 7.3 0 0 0-1.1 1.7.8.8 0 0 0 0 .1.1.1 0 0 1-.1.1h-.5l0-.1.4-.4c.2-.3.5-.5.7-.9l.1-.1.8-.9.3-.3.1 0 0-.1-.2.1-.1 0-.7.5-1.2.7-.9.5-.1 0 .1-.3-.1 0-.3.3-.4.5-.4.4a.2.2 0 0 1-.1.1h-1.1a.3.3 0 0 0 0 0l.1-.3-.3.1a4.5 4.5 0 0 0-.1.2h-.1l.2-.3-.1 0-.5.3a.4.4 0 0 1-.2 0h-2.6l0-.1.5-.6c.4-.5.6-1 .7-1.6l0-.1-.1.1a1.9 1.9 0 0 1-.3.4c-.3.3-.6.5-1 .5-.3 0-.6 0-.9-.1-.4-.2-.7-.6-.7-1.1-.1-.2-.1-.2-.2-.2a3.5 3.5 0 0 1-1.2-.6 2.3 2.3 0 0 1-.8-1.1 3.6 3.6 0 0 1-.2-1.3l0-.1.1.1.1.5c.1.3.2.6.5.9.2.2.6.4.9.5.4.1.7.1 1.1 0a1.9 1.9 0 0 0 .6-.5c.3-.3.5-.7.6-1.2l0-.1-.1.2c-.3.5-.7.9-1.2 1.1-.3.2-.7.3-1.1.2a1.6 1.6 0 0 1-1-.7 2 2 0 0 1-.3-.9 2.9 2.9 0 0 1 0-.9c0-.4.5-1.2.7-1.3l0 .2-.1.3a1.9 1.9 0 0 0-.1.9l.2.6c.2.2.4.4.6.4l.4 0a.6.6 0 0 0 .4-.1l.3-.5.3-1.1.2-.9.1-.9 0-.7.1-.7.1-.6 0-.5.1-.4 0-.7-.1-.2a2.5 2.5 0 0 1-.5-.4l-.2-.4-.2-.1a2.1 2.1 0 0 0 .3.6l.2.3.2.2a4.7 4.7 0 0 1-.2 0 2.7 2.7 0 0 1-1.3-.9c-.5-.5-.7-1-.7-1.7a5.2 5.2 0 0 1 0-1c.1-.7.2-1.2.4-1.8l.6-1.1.7-1.1c.5-.5 1.1-1 1.7-1.4.8-.5 1.5-.9 2.3-1.3l1.6-.5 2-.4.7-.1zm-1.9 22.8l-.2.2-.6.9-.1.1a.2.2 0 0 0 .1-.1l.5-.5.3-.4.1-.2-.1 0zm1.7-3.7a5.5 5.5 0 0 0-.7.6l-.3.4a1 1 0 0 1-.4.3 1.4 1.4 0 0 1-.5.1l-.1 0 0 .1.5.7.4.7.1.4.2-.1.9-.4.6-.3 1.1-.7-.1-.1-.7-.4a5.3 5.3 0 0 1-.5-.5 1.8 1.8 0 0 1-.4-.6l-.1-.2zm-5.9.3l-.1.3a3.4 3.4 0 0 1-.5 1c-.2.3-.5.4-.8.5l-.7.1-.2 0 .1.1.4.2.5.1.4-.3.6-.7.3-1.1 0-.2zm15-4.6l0 .1.1.5.1.6-.1 1.1-.1.9a6.2 6.2 0 0 1-.4 1.5l-.1.1.1 0 .3-.3c.3-.3.5-.7.6-1 .2-.5.2-1.1.1-1.6-.1-.6-.3-1.2-.6-1.9a9.1 9.1 0 0 0 0 0zm-15.1-6.5a.3.3 0 0 0 0 .1l.4.8 0 .2-.9.2.2.1.1.1-.2.1.1 0 .5.4c.1.2.2.4.2.6-.1.5-.4.9-.7 1.2l-.2.1a.2.2 0 0 0-.1.2.8.8 0 0 0 .1.2l.3.5.2.3a.4.4 0 0 1 .1.4l-.1.1 0 .2.1.1.2.1a.5.5 0 0 1 .3 0l.5.2.4.2.2 0 .1.1-.1.1-.2.1-.3.1.2-.2c-.3-.1-.7-.1-.9 0 .1.1.1.2 0 .3-.2-.1-.1-.2 0-.3a.2.2 0 0 0-.3.2c0 .1.1.2.2.2l.3 0 .2 0-.3.2 0 .1-.2 0-.2-.2a.5.5 0 0 1-.1-.3.5.5 0 0 0-.1-.2l0-.2 0-.1a1.2 1.2 0 0 1-.2-.3l0-.4.1-.1a.7.7 0 0 0 .1-.2c0-.1-.1-.3-.2-.4l-.5-.5-.1.6.2 1.1.5 1.1.8 1.5.2.3c.2.2.4.3.7.3l.6-.1.9-.1.5 0c.2-.1.4 0 .6.2l.4.5.6.8c0 .1 0 .1.1.1l.4-.4.1-.2a3.5 3.5 0 0 1-.1-.8l0-.5.1-.6a59.1 59.1 0 0 1 .3-2.3l.3-1.5.2-1.1 0-.8 0-1 0-.2c0-.2 0-.2-.2-.2a5.8 5.8 0 0 0-.6-.1c-.1 0-.2-.1-.2-.2l0-.2-.1 0 0 .2-.1.1-.2 0-1.4.1-.2-.1-.2-.2-.2-.1-.5.2a2.7 2.7 0 0 0-.7.4 1 1 0 0 1-.3.2l-.2 0 .1-.2.2-.3.1-.1-.1 0-.2.1-.4.1-.4-.1a3.6 3.6 0 0 1-.7-.8l-.1-.1zm8.6 9l-.2 0-.6.4-.3.2-.1.3.2.3.2.1.3 0c.3 0 .4-.2.6-.3a.3.3 0 0 0 .1-.3l-.2-.6 0-.1zm-.3-2.5l-.3 1-.4 1.3.8-.5.1-.2 0-.4-.1-.8 0-.4-.1 0zm3.1-8.1l.1.3.3.7.5 2 .6 1.9.3 1.1.2.8.1.6.1.4 0-.4-.1-.6-.1-.2-.3-1.2-.6-2.1-.5-1.6-.2-.7-.1-.4-.1-.3-.2-.3a7.6 7.6 0 0 1 0 0zm-11 7.6l-.1.1a.4.4 0 0 0 .4 0 4.5 4.5 0 0 0-.3-.1zm-1-2.3l-.1.1.1-.1zm.1-1.2a.1.1 0 0 0-.1 0 .2.2 0 0 0 0 .2l0 .4a.8.8 0 0 0 .1.2c0 .2.1.2.3.1l0-.1a4.5 4.5 0 0 1-.1-.2l-.1-.2-.1-.2v-.1l0-.1zm0-1a.9.9 0 0 0-.5.2l0 .1.1.3c0 .1.1.1.2 0a.7.7 0 0 1 .3 0l.5.2.1.1c0-.1 0-.2-.1-.3l-.5-.1-.3 0c.3-.1.5 0 .7 0l-.2-.2-.3-.1 0-.2zm10.2.3c-.2 0-.4.1-.6.3l-.1.1.2 0 .2 0c.3-.1.6-.1.9 0l.3 0a1 1 0 0 0-.5-.3l-.4-.1zm-7.5-3.6a.3.3 0 0 0 0 .1l.2 1 .5 1.1.1.1a.4.4 0 0 0 .2-.1l-.4-.8-.6-1.4zm2.4-6l-.6 0-.7.2-.9.3-.1 0 .1 0 .9-.1.4.1.5.1c.5.1.9.3 1.3.5l1.3 1.1.5.7.5.9.6 1.9.1.5.1.2c.2 0 .2.1.3.2l-.2.3a1.1 1.1 0 0 0-.2.3.2.2 0 0 0 .1 0l.2-.3a.6.6 0 0 0 .1-.3l0-.2c.1-.1 0-.1-.1-.1l-.1 0-.1-.2c0-.2 0-.3.2-.4l.3 0 .5-.1c.1 0 .2 0 .2.2l0 .1c0 .1 0 .2-.1.2l-.1.1a.1.1 0 0 0-.1.1c0 .1.1.3.3.4l.6.3.1 0a2.3 2.3 0 0 0-.6-.3 4.9 4.9 0 0 0-.1-.1.2.2 0 0 1-.2-.2l.2-.2.1-.2a.4.4 0 0 0 0-.1l-.2-.8a9.5 9.5 0 0 0-.8-2.1 7.5 7.5 0 0 0-1.4-1.8 4.5 4.5 0 0 0-1.2-.8 3.7 3.7 0 0 0-1-.3 6.2 6.2 0 0 0-.7-.1zm6.7 6l.1 0-.1-.1 0 .1zm-13-2.6a.1.1 0 0 1 0 0 .5.5 0 0 1-.1.1l-.4.4-.2.2c-.3.2-.5.5-.6.9a.1.1 0 0 0 0 0l.1.2 0 .2-.2.5 0 .1.3-.5.8-1.6.3-.4 0-.1zm13 2.4a0 0 0 0 1 0 0 .1.1 0 0 0 0 .1.2.2 0 0 0 0 0l0-.1a1.3 1.3 0 0 1 0 0zm-12.9-1.8l-.1 0a2.1 2.1 0 0 1-.1.2l-.2 0c-.1 0-.2.1-.3.2l-.2.6-.1.3.2 0h.2a2.6 2.6 0 0 1-.1.3l0 .1.1-.1.2-.4.1-.1 0 .1 0 .1c.1.1.1.2.1.3.1 0 .1-.2.2-.1v.2l.1 0 .4-1.1-.4 0-.1 0 .2-.4a.1.1 0 0 1 .1 0l0-.1-.1.1a.1.1 0 0 1 0 0c-.1.2-.1.2-.3.1l0-.1.1-.2zm2.1-.7l-.1 0-.2.4-.5.7c-.1.3-.3.4-.6.5l0-.1a6.1 6.1 0 0 1 .2-.6.1.1 0 0 1 0 .1l-.1.1-.5 1 .1 0c.2 0 .2 0 .3-.2l.1-.1.2-.1.1 0 .1.1 0 .2 0 .1.1 0 .4-1.2.3-.8.1-.1zm4-.3l0 .1.1.5 0 .4 0 .1-.1-.2h-.1l-.1.2-.2.2-.1 0-.1-.1-.1.1-.4.1-.1.2.1.2.1.1.7.3.1-.2.1 0 .2.1 0 .1.1-.4.3.6a.2.2 0 0 0 .1-.1l0-.4 0-.1.2.5a3 3 0 0 0 0-.4l.1-.1.2.2c0-.3-.4-1.1-.8-1.6l-.3-.4zm-2.7.7l-.2.6-.2.2-.3.1-.1-.1 0-.1-.2.1-.4-.2-.2 0-.1.3c-.1.3-.1.3.1.5l.1 0 .2 0 .4 0 .5-.2.1 0 .1.2.1-.2.1.2 0-1.4zm.3.3l-.1.1 0 .1.1.6.1 0 .2.1.6 0 .2.1.1.1-.1-.4-.2-.6-.1 0a.7.7 0 0 0-.2 0l-.6-.1zm10.2-1.7l.2.5-.1.5-.1-.1c-.1.1-.2 0-.2-.1a4.8 4.8 0 0 1-.3-.3l-.1-.1a4.9 4.9 0 0 1 0 0l.1.2.1.2 0 .2-.2 0-.1 0-.2.1.1.1-.1.2-.1.2a.2.2 0 0 1-.2.1l-.7-.2-.1-.1-.1-.1-.1-.2a.2.2 0 0 0 0 .1l0 .4-.1.1-.3-.1-.2 0 .1.2.2 0a.8.8 0 0 1 .5.3l.2.3 0-.1 0-.2.1.1.2.3.1.1a2093.8 2093.8 0 0 1-.4-.9l.1 0 .6.2.2.1.1 0 .2-.2.1 0 .1.1.2.4.1.3.1 0-.2-.3-.2-.6c.2.1.4.4.6.8l.1 0a1.6 1.6 0 0 1-.1-.1l-.1-.4 0-.3.1.1 0-.2.1 0 .2.3 0 .1-.2-.6.2.1 0-.5-.1-.4.1 0 .3.4.1.1a.3.3 0 0 1-.1-.1 27.9 27.9 0 0 1-.3-.5l-.5-.5zm-6.5.3l0 .4-.3.1c0 .2 0 .3-.1.4l-.1.1-.1.2.2.2.1.1.3 0 .2.1.1.1 0-.1.1-.1.2-.1.1 0 0 .1 0-.3.1 0 0-.3.1-.4.2.3.5.8c.2-.1.3.1.4.1l-.2-.5a.1.1 0 0 0-.1 0l-.2 0-.1-.1a3.9 3.9 0 0 0-.4-.8l-.3-.2-.3.3-.2-.1-.1-.2-.1-.1z"/></svg>',
  COMMANDCODE:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M19.334 0a4.67 4.67 0 0 0-4.666 4.668v2H9.334v-2A4.67 4.67 0 0 0 4.668 0 4.67 4.67 0 0 0 0 4.668a4.67 4.67 0 0 0 4.668 4.665h2v5.334h-2A4.67 4.67 0 0 0 0 19.334 4.67 4.67 0 0 0 4.668 24a4.67 4.67 0 0 0 4.666-4.666v-2h5.334v2A4.67 4.67 0 0 0 19.334 24 4.67 4.67 0 0 0 24 19.334a4.67 4.67 0 0 0-4.666-4.667h-2V9.333h2A4.67 4.67 0 0 0 24 4.668 4.673 4.673 0 0 0 19.334 0m-2 6.666v-2c0-1.107.893-2 2-2s2 .893 2 2-.893 2-2 2zm-12.668 0c-1.107 0-2-.893-2-2s.893-2 2-2 2 .893 2 2v2zm4.666 8V9.334h5.334v5.334zm10.002 6.667c-1.107 0-2-.893-2-2v-2h2c1.107 0 2 .892 2 2 0 1.107-.893 2-2 2m-14.668 0c-1.107 0-2-.893-2-2 0-1.108.893-2 2-2h2v2c0 1.107-.893 2-2 2"/></svg>',
  COPILOT:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M23.922 16.997C23.061 18.492 18.063 22.02 12 22.02 5.937 22.02.939 18.492.078 16.997A.641.641 0 0 1 0 16.741v-2.869a.883.883 0 0 1 .053-.22c.372-.935 1.347-2.292 2.605-2.656.167-.429.414-1.055.644-1.517a10.098 10.098 0 0 1-.052-1.086c0-1.331.282-2.499 1.132-3.368.397-.406.89-.717 1.474-.952C7.255 2.937 9.248 1.98 11.978 1.98c2.731 0 4.767.957 6.166 2.093.584.235 1.077.546 1.474.952.85.869 1.132 2.037 1.132 3.368 0 .368-.014.733-.052 1.086.23.462.477 1.088.644 1.517 1.258.364 2.233 1.721 2.605 2.656a.841.841 0 0 1 .053.22v2.869a.641.641 0 0 1-.078.256Zm-11.75-5.992h-.344a4.359 4.359 0 0 1-.355.508c-.77.947-1.918 1.492-3.508 1.492-1.725 0-2.989-.359-3.782-1.259a2.137 2.137 0 0 1-.085-.104L4 11.746v6.585c1.435.779 4.514 2.179 8 2.179 3.486 0 6.565-1.4 8-2.179v-6.585l-.098-.104s-.033.045-.085.104c-.793.9-2.057 1.259-3.782 1.259-1.59 0-2.738-.545-3.508-1.492a4.359 4.359 0 0 1-.355-.508Zm2.328 3.25c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm-5 0c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm3.313-6.185c.136 1.057.403 1.913.878 2.497.442.544 1.134.938 2.344.938 1.573 0 2.292-.337 2.657-.751.384-.435.558-1.15.558-2.361 0-1.14-.243-1.847-.705-2.319-.477-.488-1.319-.862-2.824-1.025-1.487-.161-2.192.138-2.533.529-.269.307-.437.808-.438 1.578v.021c0 .265.021.562.063.893Zm-1.626 0c.042-.331.063-.628.063-.894v-.02c-.001-.77-.169-1.271-.438-1.578-.341-.391-1.046-.69-2.533-.529-1.505.163-2.347.537-2.824 1.025-.462.472-.705 1.179-.705 2.319 0 1.211.175 1.926.558 2.361.365.414 1.084.751 2.657.751 1.21 0 1.902-.394 2.344-.938.475-.584.742-1.44.878-2.497Z"/></svg>',
  AMP:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="ol-amp-gradient" x1="12" y1="0" x2="12" y2="24" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#2c3a2a"/><stop offset=".38" stop-color="#13261c"/><stop offset=".68" stop-color="#071c17"/><stop offset="1" stop-color="#061615"/></linearGradient></defs><rect width="24" height="24" rx="3.75" fill="url(#ol-amp-gradient)"/><path fill="#dfdfc1" transform="scale(.0234375) translate(113 302.27) scale(2.8363)" d="M236 20c24.4 0 44.6 17.4 44.6 44.7 0 28.8-20.5 49.5-47.1 49.5-9.3 0-17.9-1.8-24.9-5.7-5.7-3.2-10.4-7.9-13.7-14.2l-6.8 47.5-.2 1.2h-13.7l.2-1.6 17.4-118.9h13.6l-1.5 8.8c8.2-7.4 19.3-11.3 32.1-11.3zm-188.9.2c9.3 0 17.9 1.7 24.9 5.6 5.8 3.3 10.5 8 13.8 14.3l2.3-16.4.2-1.2h13.6l-12.7 88.1-.2 1.2h-13.6l1.3-8.9c-8.1 7.6-19.3 11.4-32.1 11.4-24.4 0-44.6-17.4-44.6-44.7 0-28.8 20.5-49.4 47.1-49.4zm69.1 90.4l-.1 1.2h-13.6l12.9-88.1.1-1.2h13.6l-12.9 88.1zm24.5 0l-.2 1.2h-13.6l12.9-88.1.2-1.2h13.5l-12.8 88.1zm37.3-88.1l-12.9 88.1-.2 1.2h-13.5l12.8-88.1.2-1.2h13.6zm-129.5 9.5c-20.6 0-34.5 16.4-34.5 37 0 8.8 2.8 17.2 8.3 23.3 5.5 6.2 13.8 10.2 24.9 10.2 20.7 0 34.5-16.6 34.5-37.1 0-10-3.5-18.3-9.3-24.2-5.8-5.8-14.1-9.2-23.9-9.2zm184.9-.2c-20.7 0-34.5 16.6-34.5 37.2 0 9.9 3.5 18.2 9.3 24.1 5.8 5.8 14.1 9.2 23.9 9.2 20.6 0 34.5-16.4 34.5-36.9 0-8.9-2.8-17.3-8.3-23.4-5.5-6.1-13.8-10.2-24.9-10.2z"/></svg>',
  KIRO:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.8 0H5.2A5.2 5.2 0 000 5.2v13.6A5.2 5.2 0 005.2 24h13.6a5.2 5.2 0 005.2-5.2V5.2A5.2 5.2 0 0018.8 0z" fill="#9046FF"></path><path d="M7.97 16.376c-1.644 3.642 1.86 4.556 4.443 2.424.76 2.39 3.608.607 4.631-1.247 2.251-4.084 1.342-8.249 1.108-9.108-1.6-5.859-9.6-5.869-10.976.03-.323 1.033-.328 2.206-.507 3.423-.09.617-.16 1.009-.393 1.655-.139.373-.323.7-.62 1.257-.458.865-.264 2.53 2.101 1.665l.224-.1h-.01l-.001.001z" fill="#fff"></path><path d="M12.722 10.985c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.218-.97a.61.61 0 01.537-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005zm2.703 0c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.219-.97a.61.61 0 01.536-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005z" fill="#000"></path></svg>',
  CRUSH:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="#000" transform="translate(0 1.78)scale(.47553)"><polygon fill="#ff6daa" points="22.87 7.13 22.87 3.48 20.3 3.48 20.3 0 7.59 0 7.59 3.48 3.66 3.48 3.66 7.13 0 7.13 0 25.24 3.66 25.24 3.66 30.73 7.59 30.73 7.59 35.49 12.99 35.49 12.99 38.05 17.38 38.05 17.38 40.24 20.85 40.24 20.85 42.99 29.62 42.99 29.62 40.24 33.09 40.24 33.09 38.05 37.48 38.05 37.48 35.49 42.88 35.49 42.88 30.73 46.81 30.73 46.81 25.24 50.47 25.24 50.47 7.13 46.81 7.13 46.81 3.48 42.88 3.48 42.88 0 30.17 0 30.17 3.48 27.6 3.48 27.6 7.13 22.87 7.13"/><rect x="30.32" y="16.07" width="2.16" height="5.85"/><path d="M32.53,21.98h-2.27v-5.96h2.27v5.96Z"/><rect x="17.99" y="16.07" width="2.16" height="5.85"/><path d="M20.21,21.98h-2.27v-5.96h2.27v5.96Z"/><rect fill="#ff13a9" x="14.44" y="22.11" width="2.16" height="2.16"/><path fill="#ff388b" d="M14.5,24.21h2.05v-2.05h-2.05v2.05Z"/><rect fill="#ff13a9" x="33.87" y="22.11" width="2.16" height="2.16"/><path fill="#ff388b" d="M36.08,24.32h-2.27v-2.27h2.27v2.27Z"/><rect x="23.43" y="22.11" width="3.62" height="2.16"/><path d="M27.1,24.32h-3.73v-2.27h3.73v2.27Z"/></g></svg>',
  CLAUDE:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>',
  OPENROUTER:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M18.654 3.87a5.087 5.087 0 110 10.174L23.7 19.09c.64.641.187 1.737-.72 1.737H8.48a8.479 8.479 0 010-16.958h10.175zM8.479 7.26a5.087 5.087 0 100 10.176 5.087 5.087 0 000-10.175z"/></svg>',
  CODEX:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.911 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.182a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.096 5.98 5.98 0 0 0 .511 4.911 6.051 6.051 0 0 0 6.514 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.989 5.989 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073Zm-9.022 12.608a4.476 4.476 0 0 1-2.877-1.041l.142-.08 4.778-2.758a.795.795 0 0 0 .393-.682v-6.736l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494Zm-9.661-4.125a4.471 4.471 0 0 1-.534-3.014l.142.085 4.783 2.758a.771.771 0 0 0 .78 0l5.843-3.368v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.499 4.499 0 0 1-6.141-1.646ZM2.341 7.896a4.485 4.485 0 0 1 2.365-1.973V11.6a.766.766 0 0 0 .388.677l5.815 3.354-2.02 1.169a.076.076 0 0 1-.071 0l-4.83-2.787a4.504 4.504 0 0 1-1.647-6.141Zm16.596 3.855-5.833-3.387 2.015-1.164a.076.076 0 0 1 .071 0l4.831 2.791a4.494 4.494 0 0 1-.677 8.104v-5.677a.79.79 0 0 0-.407-.667Zm2.011-3.023-.142-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.831-2.787a4.499 4.499 0 0 1 6.68 4.66ZM8.307 12.863l-2.02-1.164a.08.08 0 0 1-.038-.056V6.074a4.499 4.499 0 0 1 7.375-3.454l-.142.081-4.778 2.758a.795.795 0 0 0-.393.681Zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z"/></svg>',
  ANTIGRAVITY:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="ol-antigravity-gradient" x1="12" y1="1.8" x2="12" y2="22.4" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="var(--ol-provider-google-red, #ea4335)"/><stop offset=".34" stop-color="var(--ol-provider-google-yellow, #fbbc04)"/><stop offset=".66" stop-color="var(--ol-provider-google-green, #34a853)"/><stop offset="1" stop-color="var(--ol-provider-google-blue, #4285f4)"/></linearGradient></defs><path d="M12 1.8C14.8 1.8 17.1 7.8 19.6 14.2C20.5 16.5 21.4 19 21.4 20.2C21.4 21.8 19.8 22.4 17.8 20.6C16.3 16.8 14.1 12.5 12 12.5C9.9 12.5 7.7 16.8 6.2 20.6C4.2 22.4 2.6 21.8 2.6 20.2C2.6 19 3.5 16.5 4.4 14.2C6.9 7.8 9.2 1.8 12 1.8Z" fill="url(#ol-antigravity-gradient)"/></svg>',
  GEMINI_CLI:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="ol-gemini-gradient" x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="var(--ol-provider-gemini-blue, #4e82ee)"/><stop offset=".52" stop-color="var(--ol-provider-gemini-purple, #8e75b2)"/><stop offset="1" stop-color="var(--ol-provider-gemini-coral, #d96570)"/></linearGradient></defs><path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81" fill="url(#ol-gemini-gradient)"/></svg>',
  OPENCODE:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 24H2V0h20Zm-5-19.2H7v14.4h10Z"/></svg>',
  GROK:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></svg>',
  KIMI: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.41 13.388l8.447-8.377c.16-.16.07-.471-.14-.471h-4.55s-.1.02-.14.06l-9.099 9.029c-.14.14-.35.02-.35-.21V4.81c0-.15-.1-.27-.221-.27H.22c-.12 0-.22.12-.22.27v18.57c0 .15.1.27.22.27h3.137c.12 0 .22-.12.22-.27v-3.79c0-.08.03-.16.08-.21l2.826-2.796c.07-.07.16-.08.241-.03l7.546 5.551a8.9 8.9 0 0 0 4.018 1.493c.12.01.23-.11.23-.27V19.76c0-.14-.08-.25-.19-.26a5.8 5.8 0 0 1-2.355-.942l-6.533-4.73c-.14-.09-.15-.32-.03-.441"/><path fill="var(--ol-provider-kimi, #007cff)" d="M21.765.351C22.998.351 24 1.353 24 2.586S22.998 4.82 21.765 4.82h-1.974c-.15 0-.26-.12-.26-.26V2.586A2.237 2.237 0 0 1 21.765.35"/></svg>',
  DEEPSEEK:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22.759 5.287C22.528 5.174 22.429 5.389 22.294 5.499C22.248 5.534 22.209 5.58 22.17 5.622C21.832 5.982 21.438 6.219 20.924 6.191C20.171 6.148 19.529 6.385 18.961 6.96C18.841 6.251 18.44 5.827 17.829 5.555C17.51 5.414 17.187 5.273 16.963 4.966C16.807 4.747 16.764 4.503 16.686 4.263C16.637 4.118 16.587 3.97 16.42 3.945C16.239 3.917 16.168 4.069 16.097 4.196C15.813 4.715 15.703 5.287 15.714 5.866C15.739 7.169 16.289 8.207 17.382 8.944C17.506 9.029 17.538 9.114 17.499 9.237C17.425 9.492 17.336 9.739 17.258 9.993C17.208 10.155 17.134 10.191 16.96 10.12C16.36 9.869 15.842 9.499 15.384 9.05C14.607 8.298 13.904 7.469 13.027 6.819C12.822 6.667 12.616 6.526 12.403 6.392C11.508 5.523 12.52 4.81 12.754 4.726C12.999 4.637 12.839 4.334 12.048 4.337C11.256 4.341 10.532 4.606 9.61 4.959C9.475 5.012 9.333 5.05 9.187 5.082C8.35 4.923 7.48 4.888 6.572 4.99C4.861 5.181 3.495 5.989 2.491 7.37C1.284 9.029 1 10.914 1.348 12.881C1.713 14.953 2.771 16.669 4.396 18.01C6.082 19.401 8.023 20.083 10.238 19.952C11.583 19.875 13.081 19.694 14.77 18.265C15.196 18.477 15.643 18.561 16.385 18.625C16.956 18.678 17.506 18.597 17.932 18.508C18.599 18.367 18.553 17.749 18.312 17.636C16.356 16.725 16.786 17.096 16.395 16.796C17.389 15.62 18.887 14.399 19.472 10.441C19.518 10.127 19.479 9.929 19.472 9.675C19.469 9.52 19.504 9.46 19.682 9.442C20.171 9.386 20.647 9.252 21.084 9.012C22.351 8.32 22.862 7.183 22.982 5.82C23 5.612 22.979 5.396 22.759 5.287ZM11.718 17.551C9.823 16.062 8.904 15.571 8.524 15.592C8.169 15.613 8.233 16.019 8.311 16.284C8.392 16.545 8.499 16.725 8.648 16.955C8.751 17.107 8.822 17.333 8.545 17.502C7.935 17.88 6.874 17.375 6.824 17.35C5.589 16.623 4.556 15.663 3.828 14.349C3.126 13.086 2.718 11.73 2.65 10.282C2.633 9.933 2.735 9.809 3.083 9.746C3.541 9.661 4.013 9.643 4.471 9.71C6.405 9.993 8.052 10.858 9.432 12.228C10.22 13.008 10.816 13.94 11.43 14.851C12.083 15.818 12.786 16.74 13.68 17.495C13.996 17.76 14.248 17.961 14.49 18.109C13.762 18.191 12.548 18.208 11.718 17.551ZM12.626 11.709C12.626 11.553 12.751 11.43 12.907 11.43C12.942 11.43 12.974 11.437 13.003 11.447C13.042 11.462 13.077 11.483 13.105 11.515C13.155 11.564 13.184 11.635 13.184 11.709C13.184 11.864 13.059 11.988 12.903 11.988C12.747 11.988 12.626 11.864 12.626 11.709ZM15.448 13.156C15.267 13.23 15.086 13.294 14.912 13.301C14.642 13.315 14.348 13.206 14.188 13.071C13.94 12.863 13.762 12.747 13.688 12.383C13.656 12.228 13.673 11.988 13.702 11.85C13.766 11.553 13.695 11.363 13.485 11.19C13.315 11.048 13.098 11.01 12.861 11.01C12.772 11.01 12.69 10.971 12.63 10.939C12.531 10.89 12.449 10.766 12.527 10.614C12.552 10.565 12.673 10.445 12.701 10.424C13.024 10.24 13.397 10.3 13.741 10.438C14.06 10.568 14.302 10.808 14.649 11.147C15.004 11.557 15.068 11.67 15.27 11.977C15.43 12.217 15.576 12.464 15.675 12.747C15.735 12.923 15.657 13.068 15.448 13.156Z"/></svg>',
  MANUAL:
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none"><path d="M16.6 3.6a2 2 0 0 1 2.8 2.8L8.5 17.3l-3.7.9.9-3.7Z"/><path d="m14.6 5.6 3.8 3.8M4 21h16"/></svg>',
};

const WINDOW_NAMES: Readonly<Record<string, string>> = {
  FIVE_HOUR: "5 hour session",
  SESSION: "Session",
  PRIMARY: "Primary window",
  SECONDARY: "Secondary window",
  HOURLY: "Hourly",
  FIVE_MINUTE: "5 minute window",
  DAILY: "Daily",
  ONE_DAY: "Daily",
  SEVEN_DAY: "Weekly",
  SEVEN_DAY_OPUS: "Weekly Opus",
  SEVEN_DAY_SONNET: "Weekly Sonnet",
  SEVEN_DAY_OAUTH_APPS: "Weekly OAuth apps",
  EXTRA_USAGE: "Extra usage",
  WEEKLY: "Weekly",
  THIRTY_DAY: "Monthly",
  MONTHLY: "Monthly",
  ON_DEMAND_MONTHLY: "On demand monthly",
  CREDITS: "Credits",
  BALANCE: "Credits",
  HARD_LIMIT: "Hard limit",
  LIMIT: "Hard limit",
};

/**
 * Where a model specific weekly bucket sorts.
 *
 * Right after the week it belongs to, and before the month, so the weekly group
 * reads as one block whatever models an account happens to have. Explicit ranks
 * above still win, which is what keeps Opus ahead of Sonnet.
 */
const MODEL_WEEKLY_RANK = 45;

/** The prefix Claude builds every model specific weekly code on. */
const MODEL_WEEKLY_PREFIX = "SEVEN_DAY_";

const WINDOW_RANK: Readonly<Record<string, number>> = {
  FIVE_HOUR: 10,
  SESSION: 10,
  PRIMARY: 15,
  SECONDARY: 16,
  HOURLY: 20,
  FIVE_MINUTE: 5,
  DAILY: 30,
  ONE_DAY: 30,
  SEVEN_DAY: 40,
  SEVEN_DAY_OPUS: 41,
  SEVEN_DAY_SONNET: 42,
  SEVEN_DAY_OAUTH_APPS: 43,
  WEEKLY: 40,
  THIRTY_DAY: 50,
  MONTHLY: 50,
  ON_DEMAND_MONTHLY: 51,
  EXTRA_USAGE: 52,
  CREDITS: 60,
  BALANCE: 60,
  HARD_LIMIT: 70,
  LIMIT: 70,
};

/**
 * The five bands, as the eye reads them.
 *
 * `tone` answers how much headroom is left and `state` answers whether the
 * reading can be trusted at all. A stale reading has no band, whatever its
 * last number was, so distrust wins over pressure here and the meter is drawn
 * in a quiet flat grey. Colour alone never carries the answer: every
 * band ships a shape beside the percentage, which is what keeps the meter
 * legible in greyscale and to a person who does not separate red from green.
 */
export type QuotaBand = "green" | "yellow" | "orange" | "red" | "stale";

const BAND_ICONS: Record<QuotaBand, string> = {
  /* Checkmark shield: normal headroom. */
  green:
    '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 1.2 2.9 3v4.3c0 3 2.1 5.8 5.1 6.6 3-.8 5.1-3.6 5.1-6.6V3Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="m5.8 7.9 1.6 1.7 3-3.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  /* Warning triangle: the watch threshold. */
  yellow:
    '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 2.2 14 13H2Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.4v3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="11.2" r=".85" fill="currentColor"/></svg>',
  /* Alert diamond: high utilisation. */
  orange:
    '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 1.6 14.4 8 8 14.4 1.6 8Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 4.9v3.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="10.7" r=".85" fill="currentColor"/></svg>',
  /* Octagon exclamation: critical depletion. */
  red: '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M5.5 1.4h5l3.6 3.6v5l-3.6 3.6h-5L1.9 10v-5Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 4.6v3.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="10.8" r=".85" fill="currentColor"/></svg>',
  /* Disconnected circle: stale, unknown, or logged out. */
  stale:
    '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="6.1" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3.7 3.7l8.6 8.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
};

/**
 * The artwork and the band shape, for a surface that is not this row.
 *
 * The tray popover draws its own compact rows at 360 pixels, where this row's
 * grid does not fit. It still has to be the same product, so it reaches for
 * the same drawings here rather than keeping a second copy that slowly
 * becomes a second opinion about what Claude's mark looks like.
 *
 * It paints itself: in currentColor, stroked for manual entry, or in its own
 * colours. `copy` makes the gradient ids of one copy its own, because a
 * reference to a gradient inside a hidden tab draws nothing at all.
 */
export function providerMarkMarkup(provider: ProviderCode, copy = ""): string {
  const paint = provider === "MANUAL"
    ? 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"'
    : 'fill="currentColor"';
  return (PROVIDER_MARKS[provider] ?? "")
    .replace(/<svg([^>]*?)( fill="none")?>/u, `<svg$1 focusable="false" ${paint}>`)
    .replaceAll("-gradient", "-gradient" + copy);
}

export function bandIconSvg(band: QuotaBand): string {
  return BAND_ICONS[band];
}

/** The band for a used percentage that is known to be fresh. */
export function bandForPercent(usedPercent: number): QuotaBand {
  return BAND_BY_TONE[headroomTone(usedPercent)] ?? "stale";
}

const BAND_BY_TONE: Readonly<Record<HeadroomTone, QuotaBand | null>> = {
  ok: "green",
  watch: "yellow",
  high: "orange",
  critical: "red",
  none: null,
};

/** The band a drawn window belongs to, or null when there is nothing to band. */
export function windowBand(window: ProviderWindowView): QuotaBand | null {
  if (window.state !== "fresh") return "stale";
  return BAND_BY_TONE[window.tone];
}

function bandIconMarkup(window: ProviderWindowView): string {
  const band = windowBand(window);
  if (band === null) return "";
  return '<span class="band-icon" aria-hidden="true">' + BAND_ICONS[band] + "</span>";
}

const STATE_LABELS: Record<SnapshotState, string> = {
  fresh: "Live",
  stale: "Stale",
  unknown: "Unknown",
};

const SOURCE_LABELS: Record<SnapshotSource, string> = {
  native_payload: "Local",
  documented_api: "API",
  internal_payload: "Provider",
  authenticated_page: "Web",
  manual_entry: "Manual",
};

const PRECISION_LABELS: Record<SnapshotPrecision, string> = {
  exact: "exact",
  estimated: "estimated",
  manual: "manual",
};

/**
 * A model specific weekly bucket, in words.
 *
 * Claude states one weekly pool per model, and those codes are built from names
 * the provider chose, so this build cannot hold a label for each one and must
 * not shout the code at a person instead. The cadence stays in front, where the
 * eye reads it, and the model follows in brackets: SEVEN_DAY_FABLE_5 reads as
 * "Weekly (Fable 5)". An explicit label always wins, because "Weekly Opus" was
 * already shipped and reads better than the generated form.
 */
function modelWeeklyName(code: string): string | null {
  if (!code.startsWith(MODEL_WEEKLY_PREFIX)) return null;
  const words = code
    .slice(MODEL_WEEKLY_PREFIX.length)
    .toLowerCase()
    .split(/[\s_-]+/u)
    .filter((word) => word !== "");
  if (words.length === 0) return null;
  const model = words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
  return "Weekly (" + model + ")";
}

export function providerMeterLabel(code: string, provider: ProviderCode): string {
  const providerLabel = sharedProviderMeterLabel(provider, code);
  if (providerLabel !== null) return providerLabel;
  const known = WINDOW_NAMES[code];
  if (known !== undefined) return known;
  const modelWeekly = modelWeeklyName(code);
  if (modelWeekly !== null) return modelWeekly;
  const numbered = code.match(/^(.+)_([2-9][0-9]*)$/u);
  if (numbered !== null) {
    const base = WINDOW_NAMES[numbered[1] ?? ""];
    if (base !== undefined) return base + " " + (numbered[2] ?? "");
  }
  const words = code
    .toLowerCase()
    .split(/[\s_-]+/u)
    .filter((word) => word !== "");
  if (words.length === 0) return "Usage window";
  if (provider === "GEMINI_CLI" && words[0] === "gemini") {
    return words
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ")
      .replace(/([0-9]) ([0-9])/gu, "$1.$2");
  }
  return words
    .map((word, index) =>
      index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word
    )
    .join(" ");
}

export function windowRank(code: string, provider?: ProviderCode): number {
  if (provider !== undefined) {
    const providerRank = providerMeterRank(provider, code);
    if (providerRank !== null) return providerRank;
  }
  const known = WINDOW_RANK[code];
  if (known !== undefined) return known;
  return code.startsWith(MODEL_WEEKLY_PREFIX) ? MODEL_WEEKLY_RANK : 90;
}

function compareWindows(left: Snapshot, right: Snapshot): number {
  const rank = windowRank(left.meter, left.provider) -
    windowRank(right.meter, right.provider);
  return rank !== 0 ? rank : left.meter.localeCompare(right.meter);
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

export function headroomTone(usedPercent: number): HeadroomTone {
  if (!Number.isFinite(usedPercent)) return "none";
  const remaining = 100 - clampPercent(usedPercent);
  if (remaining <= 10) return "critical";
  if (remaining <= 20) return "high";
  if (remaining <= 40) return "watch";
  return "ok";
}

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export function resetCountdown(
  resetAt: string | null,
  now: string
): string | null {
  if (resetAt === null) return null;
  const target = Date.parse(resetAt);
  const current = Date.parse(now);
  if (!Number.isFinite(target) || !Number.isFinite(current)) return null;
  const remaining = target - current;
  if (remaining <= 0) return "Reset time passed";
  if (remaining < MINUTE) return "Resets in under a minute";
  if (remaining < HOUR) {
    return "Resets in " + String(Math.floor(remaining / MINUTE)) + "m";
  }
  if (remaining < DAY) {
    const hours = Math.floor(remaining / HOUR);
    const minutes = Math.floor((remaining % HOUR) / MINUTE);
    return "Resets in " + String(hours) + "h " + String(minutes) + "m";
  }
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  return "Resets in " + String(days) + "d " + String(hours) + "h";
}

function sourceLine(snapshot: Snapshot): string {
  const precision = PRECISION_LABELS[snapshot.precision];
  return precision === "exact"
    ? SOURCE_LABELS[snapshot.source]
    : SOURCE_LABELS[snapshot.source] + ", " + precision;
}

function toWindowView(
  snapshot: Snapshot,
  now: string,
  updatedLabel: ProviderRowOptions["updatedLabel"],
  meterLabel: ProviderRowOptions["meterLabel"],
  presentationText: ProviderRowOptions["presentationText"],
): ProviderWindowView {
  const state = freshness(snapshot.observedAt, snapshot.expiresAt, now);
  const presentation = providerMeterPresentation(snapshot.provider, snapshot.meter);
  const label = meterLabel?.(snapshot.meter, snapshot.provider) ??
    providerMeterLabel(snapshot.meter, snapshot.provider) ?? snapshot.meter;
  if (snapshot.availability !== undefined && presentation?.displayAvailability === true) {
    const noCap = snapshot.availability === "unlimited" && snapshot.meter === "KEY_LIMIT";
    const unlimitedCredits = snapshot.provider === "CODEX" && snapshot.meter === "CREDITS" &&
      snapshot.availability === "unlimited";
    const readoutKey = noCap ? "noKeyCap" : unlimitedCredits ? "unlimitedCredits" : "unavailableScope";
    const detailKey = noCap ? "keyNoSpendingCap" : unlimitedCredits
      ? "creditBalanceLimitNotReported"
      : "managementKeyRequired";
    const readout = presentationText?.(readoutKey) ??
      (noCap ? "No key cap" : unlimitedCredits ? "Unlimited credits" : "Unavailable");
    return {
      key: snapshot.meter,
      label,
      state,
      stateLabel: STATE_LABELS[state],
      tone: "none",
      metricKind: "availability",
      usedPercent: null,
      readout,
      detail: presentationText?.(detailKey) ??
        (noCap ? "This key has no spending cap" : unlimitedCredits
          ? "No credit balance limit was reported"
          : "A management key is required"),
      resetLabel: null,
      accessibleLabel: label + ", " + readout.toLowerCase(),
      updatedLabel: updatedLabel?.(snapshot.observedAt) ?? null,
    };
  }
  const usedPercent = state === "unknown" ? null : clampPercent(snapshot.value);
  const tone = usedPercent === null ? "none" : headroomTone(usedPercent);
  const resetLabel =
    state === "unknown" ? null : resetCountdown(snapshot.resetAt, now);

  if (usedPercent === null) {
    return {
      key: snapshot.meter,
      label,
      state,
      stateLabel: STATE_LABELS[state],
      tone,
      metricKind: "percent",
      usedPercent,
      readout: "Unknown",
      detail: "No reading",
      resetLabel,
      accessibleLabel: label + ", no reliable reading",
      updatedLabel: updatedLabel?.(snapshot.observedAt) ?? null,
    };
  }

  const used = String(Math.round(usedPercent));
  const available = String(Math.round(100 - usedPercent));
  const hasMoney =
    snapshot.usedAmount !== undefined &&
    snapshot.limitAmount !== undefined &&
    snapshot.currency !== undefined;
  const balance = presentation?.valueSemantics === "balance";
  const unboundedSpend = snapshot.unit === "CREDITS" && !hasMoney && !balance;
  const metricKind = balance
    ? "balance"
    : hasMoney
    ? "bounded_spend"
    : unboundedSpend
    ? "unbounded_spend"
    : "percent";
  const balanceValue = hasMoney
    ? Math.max(0, (snapshot.limitAmount ?? 0) - (snapshot.usedAmount ?? 0))
    : snapshot.value;
  const moneyBalance = balance && snapshot.currency !== undefined
    ? (snapshot.currency === "USD" ? "$" : "CN¥") + floorFixed(balanceValue, 2)
    : null;
  const readout = moneyBalance !== null
    ? moneyBalance
    : balance
    ? presentationText?.("creditsBalance", { value: floorFixed(balanceValue, 2) }) ??
      floorFixed(balanceValue, 2) + " credits"
    : hasMoney
    ? "$" + floorFixed(snapshot.usedAmount ?? 0, 2)
    : unboundedSpend
    ? floorFixed(snapshot.value, 2) + " credits spent"
    : snapshot.provider === "KIMI"
    ? presentationText?.("percentUsed", { value: used }) ?? used + "% used"
    : used + "%";
  const detail = balance && hasMoney
    ? presentationText?.("accountBalanceDetail", {
      purchased: "$" + floorFixed(snapshot.limitAmount ?? 0, 2),
      used: "$" + floorFixed(snapshot.usedAmount ?? 0, 2),
    }) ?? "$" + floorFixed(snapshot.limitAmount ?? 0, 2) + " purchased, $" +
      floorFixed(snapshot.usedAmount ?? 0, 2) + " used"
    : balance
    ? presentationText?.("balance") ?? "Balance"
    : hasMoney
    ? "$" +
      floorFixed(snapshot.limitAmount ?? 0, 2) +
      " limit, " +
      available +
      "% free"
    : unboundedSpend
    ? "No budget ceiling"
    : available + "% free";
  const reset = resetLabel === null ? "" : ", " + resetLabel.toLowerCase();

  return {
    key: snapshot.meter,
    label,
    state,
    stateLabel: STATE_LABELS[state],
    tone: unboundedSpend || balance ? "none" : tone,
    metricKind,
    usedPercent: unboundedSpend || balance ? null : usedPercent,
    readout,
    detail,
    resetLabel,
    accessibleLabel: label + ", " + readout + ", " + detail + reset,
    updatedLabel: updatedLabel?.(snapshot.observedAt) ?? null,
  };
}

function safeAccountLabel(snapshot: Snapshot | undefined, accountId: string | null): string | null {
  const label = snapshot?.accountLabel?.trim() ?? "";
  if (label === "" || label === accountId || label.includes("@") || label === "default") return null;
  return label;
}

function compareAccountIds(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left.localeCompare(right);
}

function fallbackFor(
  provider: ProviderCode
): NonNullable<ProviderAccountRowView["fallback"]> {
  if (provider === "MANUAL") {
    return {
      kind: "manual_entry",
      title: "Manual entry",
      detail: "Add a limit in Accounts",
    };
  }
  return {
    kind: "not_found",
    title: "Not connected",
    detail: "Open Accounts",
  };
}

export function buildProviderAccountRows(
  snapshots: readonly Snapshot[],
  now: string,
  failures: readonly ProviderFailure[] = [],
  options: ProviderRowOptions = {}
): readonly ProviderAccountRowView[] {
  const eligibleSnapshots = snapshots.filter(isSnapshotDisplayEligible);
  const observed = new Set(eligibleSnapshots.map((snapshot) => snapshot.provider));
  const providers = options.providers ?? recognizedProviders.filter(code => observed.has(code));
  const failureByProvider = new Map(
    dedupeFailures(failures).map((failure) => [
      failure.provider,
      failureSentence[failure.category],
    ])
  );
  const rows: ProviderAccountRowView[] = [];

  for (const provider of providers) {
    const groups = new Map<string | null, Snapshot[]>();
    for (const snapshot of eligibleSnapshots) {
      if (snapshot.provider !== provider) continue;
      const accountId = snapshot.accountId ?? null;
      const held = groups.get(accountId);
      if (held === undefined) groups.set(accountId, [snapshot]);
      else held.push(snapshot);
    }

    if (groups.size === 0) {
      const fallback = fallbackFor(provider);
      rows.push({
        key: provider + ":fallback",
        provider,
        providerLabel: PROVIDER_NAMES[provider],
        accountId: null,
        accountLabel: provider === "MANUAL" ? "Local" : "No account",
        showAccountLabel: false,
        sourceLabel: null,
        windows: [],
        fallback,
        failure: failureByProvider.get(provider) ?? null,
        demo: options.demo ?? false,
      });
      continue;
    }

    const accountIds = [...groups.keys()].sort(compareAccountIds);
    for (const [accountIndex, accountId] of accountIds.entries()) {
      const accountSnapshots = [...(groups.get(accountId) ?? [])].sort(
        compareWindows
      );
      const lead = accountSnapshots[0];
      rows.push({
        key:
          provider +
          ":account:" +
          (accountId === null ? "absent" : "named:" + accountId),
        provider,
        providerLabel: PROVIDER_NAMES[provider],
        accountId,
        accountLabel: safeAccountLabel(lead, accountId) ??
          options.accountLabel?.(accountId, accountIndex + 1) ??
          "Account " + String(accountIndex + 1),
        showAccountLabel: groups.size > 1,
        sourceLabel: lead === undefined ? null : sourceLine(lead),
        windows: accountSnapshots.map((snapshot) =>
          toWindowView(
            snapshot,
            now,
            options.updatedLabel,
            options.meterLabel,
            options.presentationText,
          )
        ),
        fallback: null,
        failure: failureByProvider.get(provider) ?? null,
        demo: options.demo ?? false,
      });
    }
  }

  return rows;
}

function escapeText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function percentLabel(window: ProviderWindowView): string {
  return window.usedPercent === null
    ? "No data"
    : Math.round(window.usedPercent) + "%";
}

export type ProviderMetricColumn = "session" | "week" | "month";

const METRIC_METERS: Readonly<
  Record<ProviderMetricColumn, ReadonlySet<string>>
> = {
  session: new Set(["FIVE_MINUTE", "HOURLY", "FIVE_HOUR", "SESSION"]),
  week: new Set(["SEVEN_DAY", "SEVEN_DAY_OPUS", "SEVEN_DAY_SONNET", "WEEKLY"]),
  month: new Set(["THIRTY_DAY", "MONTHLY", "ON_DEMAND_MONTHLY"]),
};

function baseMeterKey(key: string): string {
  return key.replace(/_([2-9][0-9]*)$/u, "");
}

export function closestToLimit(
  windows: readonly ProviderWindowView[]
): ProviderWindowView | null {
  let closest: ProviderWindowView | null = null;
  for (const window of windows) {
    if (closest === null) {
      closest = window;
      continue;
    }
    if (window.usedPercent === null) continue;
    if (
      closest.usedPercent === null ||
      window.usedPercent > closest.usedPercent
    ) {
      closest = window;
    }
  }
  return closest;
}

export function windowForMetric(
  windows: readonly ProviderWindowView[],
  metric: ProviderMetricColumn
): ProviderWindowView | null {
  return closestToLimit(
    windows.filter((window) =>
      METRIC_METERS[metric].has(baseMeterKey(window.key))
    )
  );
}

function meterMarkup(window: ProviderWindowView, className: string): string {
  if (
    window.metricKind === "unbounded_spend" ||
    window.metricKind === "balance" ||
    window.metricKind === "availability"
  ) {
    return (
      '<span class="' +
      className +
      ' neutral" aria-label="' +
      escapeText(window.accessibleLabel) +
      '"></span>'
    );
  }
  const valueAttributes =
    window.usedPercent === null
      ? 'aria-valuetext="No data"'
      : 'aria-valuenow="' +
        String(window.usedPercent) +
        '" aria-valuetext="' +
        escapeText(percentLabel(window) + " used") +
        '"';
  const fill =
    window.usedPercent === null
      ? ""
      : '<span class="meter-fill" style="width:' +
        String(window.usedPercent) +
        '%"></span>';

  return (
    '<span class="' +
    className +
    '" role="progressbar" aria-label="' +
    escapeText(window.label) +
    '" aria-valuemin="0" aria-valuemax="100" ' +
    valueAttributes +
    ">" +
    fill +
    "</span>"
  );
}

function compactResetLabel(resetLabel: string | null): string {
  if (resetLabel === null || resetLabel === "Reset time passed") return "";
  if (resetLabel === "Resets in under a minute") return "under 1m";
  return resetLabel.replace(/^Resets in /u, "");
}

function windowLineMarkup(window: ProviderWindowView): string {
  const reset = compactResetLabel(window.resetLabel);
  const updated = window.updatedLabel === null
    ? ""
    : '<small class="window-updated">' + escapeText(window.updatedLabel) + "</small>";
  return (
    '<div class="window-line" data-tone="' +
    window.tone +
    '" data-state="' +
    window.state +
    '" data-band="' +
    (windowBand(window) ?? "none") +
    '" aria-label="' +
    escapeText(window.accessibleLabel) +
    '">' +
    '<span class="window-name" title="' +
    escapeText(window.label) +
    '">' +
    escapeText(window.label) + updated +
    "</span>" +
    meterMarkup(window, "window-meter") +
    '<span class="window-readout">' +
    bandIconMarkup(window) +
    '<strong class="window-percent">' +
    escapeText(window.readout) +
    "</strong></span>" +
    '<span class="window-reset">' +
    escapeText(reset) +
    "</span></div>"
  );
}

export function providerTableHeaderMarkup(): string {
  return "";
}

export function providerRowMarkup(row: ProviderAccountRowView): string {
  const accessibleName = row.showAccountLabel
    ? row.providerLabel + ", " + row.accountLabel
    : row.providerLabel;
  return (
    '<article class="row" aria-label="' +
    escapeText(accessibleName) +
    '">' +
    '<header class="identity"><span class="identity-name">' +
    '<span class="mark" aria-hidden="true">' +
    PROVIDER_MARKS[row.provider] +
    '</span><strong class="provider-name">' +
    escapeText(row.providerLabel) +
    "</strong>" +
    (row.showAccountLabel
      ? '<span class="account-label">' + escapeText(row.accountLabel) + "</span>"
      : "") +
    "</span>" +
    /* Two column headings, over the two columns they name. They are what
       turns a stack of lines into a table a person can read down. */
    '<span class="column-label">Used</span>' +
    '<span class="column-label">Resets in</span>' +
    '<slot name="actions"></slot>' +
    "</header>" +
    '<div class="windows">' +
    row.windows.map(windowLineMarkup).join("") +
    '</div><slot name="footer"></slot></article>'
  );
}

const PROVIDER_ROW_STYLE = `
:host {
  display: block;
  min-width: 0;
  height: 100%;
  container-type: inline-size;
  color: var(--ol-heading, var(--heading));
  font-family: var(--ol-font-sans, ui-sans-serif, system-ui, sans-serif);
  --row-surface: var(--ol-surface, var(--surface));
  --row-raised: var(--ol-raised, var(--raised));
  --row-heading: var(--ol-heading, var(--heading));
  --row-soft: var(--ol-soft, var(--soft));
  --row-muted: var(--ol-muted, var(--muted));
  --row-hairline: var(--ol-hairline, var(--hairline));
  --row-hairline-strong: var(--ol-hairline-strong, var(--hairline-strong));
  --row-ok: var(--ol-band-green-fill, var(--ol-meter-ok, var(--meter-ok)));
  --row-watch: var(--ol-band-yellow-fill, var(--ol-meter-watch, var(--meter-watch)));
  --row-high: var(--ol-band-orange-fill, var(--ol-meter-high, var(--meter-high)));
  --row-critical: var(--ol-band-red-fill, var(--ol-meter-critical, var(--meter-critical)));
  --row-ok-label: var(--ol-band-green-label, var(--row-ok));
  --row-watch-label: var(--ol-band-yellow-label, var(--row-watch));
  --row-high-label: var(--ol-band-orange-label, var(--row-high));
  --row-critical-label: var(--ol-band-red-label, var(--row-critical));
  --row-stale-label: var(--ol-band-stale-label, var(--ol-muted, var(--muted)));
  --row-track: var(--ol-meter-empty, var(--meter-empty));
  --row-ghost: var(--ol-meter-ghost, var(--meter-ghost));
  --row-accent: var(--ol-accent, var(--accent));
}
* { box-sizing: border-box; }
:host([data-provider="CLAUDE"]) .mark { color: var(--ol-provider-claude); }
:host([data-provider="OPENROUTER"]) .mark { color: var(--ol-provider-openrouter); }
:host([data-provider="CODEX"]) .mark { color: var(--ol-provider-codex); }
:host([data-provider="ANTIGRAVITY"]) .mark { color: var(--ol-provider-antigravity); }
:host([data-provider="GEMINI_CLI"]) .mark { color: var(--ol-provider-gemini); }
:host([data-provider="OPENCODE"]) .mark { color: var(--ol-provider-opencode); }
:host([data-provider="GROK"]) .mark { color: var(--ol-provider-grok); }
:host([data-provider="DEEPSEEK"]) .mark { color: var(--ol-provider-deepseek); }
:host([data-provider="MANUAL"]) .mark { color: var(--ol-provider-manual); }
:host([data-provider="MANUAL"]) .mark svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
@keyframes olMeterArrive {
  from { transform: scaleX(0.84); }
  to { transform: scaleX(1); }
}
@media (hover: hover) {
  .row:hover {
    border-color: var(--row-hairline-strong);
    background: var(--row-raised);
  }
}

/*
 * One provider heading, then one compact four item line for every window.
 *
 * The heading and the lines share a single grid definition, named once below.
 * That is the whole point of this block: the mark and the provider name start
 * on the same left edge as every window name under them, and the two column
 * headings sit exactly over the percentage and the countdown they name. A
 * heading laid out on its own axis is what makes a card read as a poster with
 * a table stapled underneath rather than as one object.
 */
.row {
  display: grid;
  /* One column, at every width. 2.0.1 also carried a six column table form
     whose narrow window grid areas outlived this override and scattered the
     heading and the lines at 520 pixels; nothing draws that form, so it went. */
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: var(--ol-space-3);
  min-width: 0;
  min-height: 0;
  height: 100%;
  padding: var(--ol-space-4);
  overflow: hidden;
  container-type: inline-size;
  border: 1px solid var(--row-hairline);
  border-radius: var(--ol-radius-md);
  background: var(--row-surface);
  box-shadow: var(--ol-elev-1);
  transition: border-color var(--ol-motion-fast) var(--ol-ease-out), background-color var(--ol-motion-fast) var(--ol-ease-out), transform var(--ol-motion-base) var(--ol-ease-out);
  /* The one grid the heading and every line share, in one place. */
  --row-columns: minmax(8rem, 1fr) minmax(7.5rem, 1.6fr) 4.5rem 5rem 2rem;
}
.identity {
  display: grid;
  min-width: 0;
  min-height: 0;
  grid-template-columns: var(--row-columns);
  align-items: center;
  gap: var(--ol-space-3);
  padding: 0 0 var(--ol-space-3);
  border: 0;
  border-bottom: 1px solid var(--row-hairline);
}
slot[name="actions"] { display: contents; }
::slotted([slot="actions"]) {
  grid-column: 5;
  justify-self: end;
}
slot[name="footer"] {
  display: block;
  min-width: 0;
  margin-top: auto;
}
::slotted([slot="footer"]) {
  display: block;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  color: var(--row-muted);
  font-size: var(--ol-text-micro);
  line-height: 1.25;
}
.identity-name {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--ol-space-2);
  /* Over the name and the meter, so the mark never crowds the first bar. */
  grid-column: 1 / 3;
}
.account-label {
  min-width: 0;
  overflow: hidden;
  color: var(--row-muted);
  font-size: var(--ol-text-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.column-label {
  color: var(--row-muted);
  font-size: var(--ol-text-micro);
  letter-spacing: 0.08em;
  line-height: 1;
  text-align: right;
  text-transform: uppercase;
  white-space: nowrap;
}
.mark svg { fill: currentColor; }
.mark {
  display: grid;
  width: 1.75rem;
  height: 1.75rem;
  flex: none;
  place-items: center;
  border-radius: var(--ol-radius-sm);
  background: var(--row-raised);
  color: var(--row-heading);
}
.mark svg { width: 1.25rem; height: 1.25rem; }
.provider-name {
  min-width: 0;
  overflow: hidden;
  color: var(--row-heading);
  font-size: var(--ol-text-label);
  font-weight: var(--ol-weight-semibold);
  line-height: var(--ol-leading-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.windows {
  display: grid;
  gap: var(--ol-space-3);
}
.window-line {
  display: grid;
  min-width: 0;
  grid-template-columns: var(--row-columns);
  align-items: center;
  gap: var(--ol-space-3);
}
.window-name,
.window-reset,
.window-percent {
  min-width: 0;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
  line-height: var(--ol-leading-tight);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.window-name {
  color: var(--row-soft);
  font-size: var(--ol-text-body);
}
.window-updated {
  display: block;
  margin-top: var(--ol-space-1);
  color: var(--row-muted);
  font-size: var(--ol-text-micro);
  font-weight: var(--ol-weight-normal);
}
.window-meter {
  position: relative;
  display: block;
  min-width: 0;
  height: var(--ol-meter-height);
  overflow: hidden;
  border-radius: var(--ol-meter-radius);
  background: var(--row-track);
}
.window-line[data-state="unknown"] .window-meter {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--row-ghost);
}
.window-line[data-band="green"] .meter-fill { background: var(--row-ok); }
.window-line[data-band="yellow"] .meter-fill { background: var(--row-watch); }
.window-line[data-band="orange"] .meter-fill { background: var(--row-high); }
.window-line[data-band="red"] .meter-fill { background: var(--row-critical); }
.window-meter.neutral {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--row-hairline-strong);
}
/* A stale window keeps the measured width in a quiet flat grey. */
.window-line[data-band="stale"] .meter-fill {
  background: var(--ol-band-stale-fill, var(--row-ghost));
  opacity: var(--ol-band-stale-opacity, 0.88);
}
.window-readout {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  justify-content: flex-end;
  gap: var(--ol-space-1);
}
/* Shape beside hue. The band icon is the half of the answer that survives
   greyscale, a colour vision difference, and a glance from across a desk. */
.band-icon {
  display: inline-flex;
  flex: none;
  color: inherit;
}
.band-icon svg {
  width: 0.875rem;
  height: 0.875rem;
  display: block;
}
.window-percent {
  color: var(--row-accent);
  font-size: var(--ol-text-body);
  font-weight: var(--ol-weight-semibold);
  text-align: right;
}
.window-line[data-band="green"] .window-readout { color: var(--row-ok-label); }
.window-line[data-band="yellow"] .window-readout { color: var(--row-watch-label); }
.window-line[data-band="orange"] .window-readout { color: var(--row-high-label); }
.window-line[data-band="red"] .window-readout { color: var(--row-critical-label); }
.window-line[data-band="stale"] .window-readout { color: var(--row-stale-label); }
.window-line .window-percent { color: inherit; }
.window-line[data-band="none"] .window-readout { color: var(--row-soft); }
/* Crossing 60, 80 or 90 changes the hue. The width tween is the slower of the
   two so the bar arrives at its new length just after it has admitted its new
   band, which is what makes a threshold feel crossed rather than redrawn. */
.meter-fill {
  display: block;
  height: 100%;
  transform-origin: left center;
  border-radius: inherit;
  background: var(--row-ghost);
  animation: olMeterArrive var(--ol-motion-slow) var(--ol-ease-out) both;
  transition: width var(--ol-motion-base, 180ms)
      var(--ol-ease-out, cubic-bezier(0.16, 1, 0.3, 1)),
    background-color var(--ol-motion-fast, 120ms) linear;
}
.window-readout {
  transition: color var(--ol-motion-fast, 120ms) linear;
}
.window-reset {
  min-height: 1em;
  color: var(--row-muted);
  font-size: var(--ol-text-micro);
  text-align: right;
}
@container (max-width: 30rem) {
  .identity {
    min-height: 0;
    grid-template-columns: minmax(0, 1fr) 2rem;
    padding: 0;
    border: 0;
  }
  .identity-name {
    grid-column: 1;
    display: grid;
    grid-template-columns: 1.75rem minmax(0, 1fr);
    column-gap: var(--ol-space-2);
    row-gap: 0.125rem;
  }
  .mark { grid-column: 1; grid-row: 1 / 3; }
  .provider-name,
  .account-label { grid-column: 2; }
  .windows { gap: var(--ol-space-2); }
  .identity,
  .window-line { gap: var(--ol-space-2); }
  .window-line {
    grid-template-columns: minmax(4.25rem, 0.9fr) minmax(3rem, 1.25fr) minmax(max-content, 3rem) minmax(max-content, 3.5rem);
    column-gap: 0.375rem;
  }
  .column-label { display: none; }
  ::slotted([slot="actions"]) { grid-column: 2; }
  .account-label { display: block; }
  .window-name,
  .window-percent { font-size: var(--ol-text-micro); }
  .band-icon svg { width: 0.75rem; height: 0.75rem; }
  .window-reset { font-size: var(--ol-text-micro); }
}
:host([data-layout="stacked"]) .column-label { display: none; }
:host([data-layout="stacked"]) .row {
  height: auto;
}
:host([data-layout="stacked"]) .identity {
  grid-template-columns: minmax(0, 1fr) 2rem;
}
:host([data-layout="stacked"]) .identity-name {
  grid-column: 1;
  align-items: center;
}
:host([data-layout="stacked"]) .mark { grid-row: 1; }
:host([data-layout="stacked"]) ::slotted([slot="actions"]) { grid-column: 2; }
/* Two lines that size on their own, so a long reset time never shortens the bar under it. */
:host([data-layout="stacked"]) .window-line {
  display: flex;
  flex-wrap: wrap;
  gap: calc(var(--ol-space-2) / 2) var(--ol-space-3);
}
:host([data-layout="stacked"]) .window-line::before { flex: 0 0 100%; order: 1; content: ""; }
:host([data-layout="stacked"]) .window-name {
  flex: 1 1 0;
  overflow: visible;
  text-overflow: clip;
  white-space: normal;
}
:host([data-layout="stacked"]) .window-reset {
  overflow: visible;
  font-size: var(--ol-text-caption);
  text-overflow: clip;
}
:host([data-layout="stacked"]) .window-meter { flex: 1 1 0; order: 2; }
:host([data-layout="stacked"]) .window-readout { min-width: 3.75rem; order: 2; }
:host([data-layout="stacked"]) .window-percent { overflow: visible; text-overflow: clip; }
:host([data-layout="stacked"]) .window-updated { font-size: var(--ol-text-micro); }
@media (prefers-reduced-motion: reduce) {
  .meter-fill { animation: none; }
  .meter-fill,
  .window-readout { transition: none; }
}
`;

const PROVIDER_TABLE_HEADER_STYLE = `
:host {
  display: block;
  min-width: 0;
}
`;

export const PROVIDER_TABLE_HEADER_TAG = "openlimiter-provider-table-header";

export function defineProviderTableHeaderElement(): void {
  if (typeof globalThis.customElements === "undefined") return;
  if (globalThis.customElements.get(PROVIDER_TABLE_HEADER_TAG) !== undefined)
    return;
  const BaseElement = globalThis.HTMLElement;
  if (typeof BaseElement === "undefined") return;

  class OpenLimiterProviderTableHeader extends BaseElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML =
        "<style>" +
        PROVIDER_TABLE_HEADER_STYLE +
        "</style>" +
        providerTableHeaderMarkup();
    }
  }

  globalThis.customElements.define(
    PROVIDER_TABLE_HEADER_TAG,
    OpenLimiterProviderTableHeader
  );
}

export function createProviderTableHeaderElement(
  ownerDocument?: Document
): HTMLElement {
  defineProviderTableHeaderElement();
  const documentRef = ownerDocument ?? globalThis.document;
  if (documentRef === undefined) {
    throw new Error(
      "A document is required to create a provider table header."
    );
  }
  return documentRef.createElement(PROVIDER_TABLE_HEADER_TAG);
}

export const PROVIDER_ROW_TAG = "openlimiter-provider-row";

interface ProviderRowHost extends HTMLElement {
  rowData: ProviderAccountRowView;
}

export function defineProviderRowElement(): void {
  if (typeof globalThis.customElements === "undefined") return;
  if (globalThis.customElements.get(PROVIDER_ROW_TAG) !== undefined) return;
  const BaseElement = globalThis.HTMLElement;
  if (typeof BaseElement === "undefined") return;

  class OpenLimiterProviderRow extends BaseElement implements ProviderRowHost {
    readonly #root: ShadowRoot;
    #rowData: ProviderAccountRowView | null = null;

    constructor() {
      super();
      this.#root = this.attachShadow({ mode: "open" });
    }

    set rowData(value: ProviderAccountRowView) {
      this.#rowData = value;
      this.dataset["provider"] = value.provider;
      if (value.accountId === null) delete this.dataset["account"];
      else this.dataset["account"] = value.accountId;
      this.#render();
    }

    get rowData(): ProviderAccountRowView {
      if (this.#rowData === null) {
        throw new Error("Provider row data has not been assigned.");
      }
      return this.#rowData;
    }

    #render(): void {
      if (this.#rowData === null) return;
      this.#root.innerHTML =
        "<style>" +
        PROVIDER_ROW_STYLE +
        "</style>" +
        providerRowMarkup(this.#rowData);
    }
  }

  globalThis.customElements.define(PROVIDER_ROW_TAG, OpenLimiterProviderRow);
}

export function setProviderRowData(
  element: HTMLElement,
  row: ProviderAccountRowView
): void {
  defineProviderRowElement();
  (element as ProviderRowHost).rowData = row;
}

export function createProviderRowElement(
  row: ProviderAccountRowView,
  ownerDocument?: Document
): HTMLElement {
  defineProviderRowElement();
  const documentRef = ownerDocument ?? globalThis.document;
  if (documentRef === undefined) {
    throw new Error("A document is required to create a provider row.");
  }
  const element = documentRef.createElement(PROVIDER_ROW_TAG);
  setProviderRowData(element, row);
  return element;
}
