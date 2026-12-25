/**
 * Generated file. Do not edit.
 *
 * Mirrored verbatim from the package source by app/app/engine/sync.mjs.
 * Only import specifiers were rewritten. Edit the package instead, then run
 * the script again.
 */
import { freshnessPolicy } from "../core";
import type {
  ConnectionTool,
  ConnectorContract,
  ConnectorLabels,
  ConnectorResult,
  RawMeter
} from "../core";
import {
  boundedNumber,
  connectorConnection,
  futureInstant,
  rawMeter,
  record
} from "./shared";

export const manualLabels = {
  credentialOrigin: "user-entered",
  dataInterfaceStatus: "manual",
  automationRisk: "low",
  verification: "UNVERIFIED"
} as const satisfies ConnectorLabels;

/** File name the manual connector reads inside the state directory. */
export const MANUAL_FILE_NAME = "manual.json";

/**
 * Environment marker the CLI sets when that file is present.
 *
 * Detection stays pure: the connector only reads the supplied environment map,
 * and the caller is the one that looks at the disk.
 */
export const MANUAL_FILE_MARKER = "OPENLIMITER_MANUAL_FILE";

export const manualInput = {
  kind: "user_input",
  pathTemplate: "{openlimiterState}/" + MANUAL_FILE_NAME,
  readMode: "read_only"
} as const;

const safeName = /^[A-Z][A-Z0-9_]{0,31}$/u;
const MAX_ENTRIES = 10;

/**
 * Parse a manual quota document.
 *
 * Shape: { "version": 1, "meters": [ { "name": "MONTHLY",
 * "used_percent": 35, "reset_at": "2026-09-01T00:00:00.000Z" } ] }
 *
 * A row that fails validation is dropped, the remaining rows still count, and
 * a document where nothing survives returns null. Nothing is repaired.
 */
export function parseManualPayload(payload: unknown, now: string): RawMeter[] | null {
  const root = record(payload);
  const entries = root?.["meters"];
  // Both file readers supply the edit time. An explicit import happens now.
  const stamp = root?.["observedAt"] === undefined ? now : root["observedAt"];
  if (!Array.isArray(entries) || entries.length === 0 || typeof stamp !== "string") return null;
  const observed = Math.min(Date.parse(stamp), Date.parse(now));
  if (!Number.isFinite(observed)) return null;
  const observedAt = new Date(observed).toISOString();
  const { expiresAt } = freshnessPolicy({ sourceClass: "manual_entry", observedAt, now });
  const meters: RawMeter[] = [];
  for (const entry of entries.slice(0, MAX_ENTRIES)) {
    const input = record(entry);
    const name = input?.["name"];
    const percent = boundedNumber(input?.["used_percent"]);
    const resetAt = futureInstant(input?.["reset_at"], now);
    if (
      typeof name !== "string" ||
      !safeName.test(name) ||
      percent === null ||
      resetAt === null
    ) continue;
    meters.push(rawMeter({
      provider: "MANUAL",
      meter: name,
      value: percent,
      window: { kind: "fixed" },
      resetAt,
      source: "manual_entry",
      precision: "manual",
      observedAt,
      expiresAt,
      labels: manualLabels
    }));
  }
  return meters.length === 0 ? null : meters;
}

/** A person maintains this document, so no tool is named. */
export const MANUAL_TOOL: ConnectionTool = null;

export const manualConnector: ConnectorContract = {
  id: "manual",
  encoding: "json",
  displayName: "Manual",
  labels: manualLabels,
  detect(environment) {
    return environment[MANUAL_FILE_MARKER] === "available";
  },
  async read(context): Promise<ConnectorResult> {
    const meters = parseManualPayload(context.payload, context.now);
    const connection = connectorConnection(
      meters !== null,
      context.payload,
      MANUAL_TOOL
    );
    return meters === null
      ? { ok: false, reason: "unknown", connection }
      : { ok: true, meters, connection };
  }
};
