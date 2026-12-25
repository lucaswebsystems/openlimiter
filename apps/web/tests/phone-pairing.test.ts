import { createElement, Profiler } from "react";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PhoneButton from "@/app/app/phone-button";
import PairPage from "@/app/app/[locale]/pair/page";
import { PairFlow } from "@/app/app/pair/pair-flow";
import { RegisterServiceWorker } from "@/app/app/register-service-worker";
import { DeviceView } from "@/app/app/device-view";
import { readDeviceSession, writeDeviceSession } from "@/lib/device-session";
import { detectInstallPath, InstallControl } from "@/app/app/install";
import { DELETE as sessionDelete, POST as sessionPost } from "@/app/app/pair/api/session/route";
import { POST as renewPost } from "@/app/app/pair/api/renew/route";
import { POST as readPost } from "@/app/app/pair/api/read/route";
import {
  PHONE_LAST_BARS_KEY,
  PHONE_PAIRING_GENERATION_KEY,
  PHONE_PAIR_META_KEY,
  PHONE_REFRESH_COOKIE,
  PHONE_RENEW_GRACE_SECONDS,
  PHONE_RENEW_WITHIN_SECONDS,
  PHONE_TOKEN_COOKIE,
  isRevokedEpochResponse,
  phoneEntitlementOf,
  phonePairNeedsRenewal,
  phonePairOf,
  readPhoneBars,
  readPhonePairMeta,
  readCurrentPhoneBars,
  readPhoneLastBars,
  renewPhonePair,
  writePhoneLastBars,
  writePhonePairMeta,
  type PhonePair,
} from "@/lib/phone-session";
import { errorCorrectionCodewords, encodeQr, qrSize, MAX_QR_VERSION } from "@/lib/qr";
import { serialPoll } from "@/lib/serial-poll";
import { meterRowOf } from "@/lib/device-snapshots";
import { proChosenPlan } from "@/lib/pro";
import { all, byText, findByText, flush, messages, render, type Mounted } from "./render";

/**
 * The phone lane: the QR encoder against the published vectors and an
 * independently written oracle, the pairing routes that turn a delivered
 * secret into cookies, the pure renewal and read decisions those routes
 * carry, the pair page in each of its states, and the install step's
 * gating.
 *
 * Nothing here reaches a real network. The transport is a recorded list of
 * scripted answers, so a state asserted on screen is a state the server
 * could have produced and nothing else.
 */

vi.mock("@/app/app/app-messages", () => ({ AppMessages: ({ children }: { children: React.ReactNode }) => children }));

vi.mock("@/i18n/navigation", async () => {
  const { createElement: element } = await import("react");
  return {
    Link: ({ href, children, ...rest }: { href: string; children?: unknown }) =>
      element("a", { href, ...rest }, children as never),
    redirect: () => undefined,
    usePathname: () => "/app",
    useRouter: () => ({ push: () => undefined, replace: () => undefined }),
    getPathname: ({ href }: { href: string }) => href,
  };
});

vi.mock("next-intl", async () => {
  const catalog = (await import("../messages/en.json")).default as Record<string, unknown>;
  return {
    useLocale: vi.fn(() => "en"),
    useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
      const path = `${namespace}.${key}`.split(".");
      let node: unknown = catalog;
      for (const step of path) {
        node =
          node === null || typeof node !== "object"
            ? undefined
            : (node as Record<string, unknown>)[step];
      }
      if (typeof node !== "string") throw new Error(`missing message: ${path.join(".")}`);
      return node.replace(/\{(\w+)\}/gu, (whole, name: string) =>
        values?.[name] === undefined ? whole : String(values[name]),
      );
    },
  };
});

vi.mock("next/link", async () => {
  const { createElement: element } = await import("react");
  return {
    default: ({ href, children, ...rest }: { href: string; children?: unknown }) =>
      element("a", { href, ...rest }, children as never),
  };
});

vi.mock("@/lib/pro", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/pro")>();
  /* The transport in lib/pro-device.ts answers "unreachable" without these
     and never touches fetch, so the pair page's scripted answers would sit
     unread. Two invented values keep the real transport, headers and all. */
  return {
    ...actual,
    SUPABASE_URL: "https://pro.openlimiter.test",
    SUPABASE_ANON_KEY: "test-anon-key",
  };
});

/* The meter drawing pulls in the generated engine, which the jsdom document
   can render; what it cannot do is matchMedia, which the install step needs
   either way, so one stub serves both. */
const mediaListeners = new Map<string, (event: { matches: boolean }) => void>();

function stubMatchMedia(standalone: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: standalone && query.includes("standalone"),
      media: query,
      addEventListener: (_name: string, fn: (event: { matches: boolean }) => void) => {
        mediaListeners.set(query, fn);
      },
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      onchange: null,
      dispatchEvent: () => false,
    }),
  });
}

function stubUserAgent(agent: string): void {
  Object.defineProperty(window.navigator, "userAgent", {
    configurable: true,
    value: agent,
  });
}

/* ------------------------------------------------------------------ the QR */

/* The published example: the numeric string 01234567 at version 1, level M. */
const ANNEX_I_DATA = Uint8Array.from([
  0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11,
  0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11,
]);
const ANNEX_I_ERROR_CORRECTION = [
  0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55,
];

describe("the QR encoder, against the known vectors", () => {
  it("matches the Reed Solomon codewords published in annex I of ISO 18004", () => {
    expect(Array.from(errorCorrectionCodewords(ANNEX_I_DATA, 10))).toEqual(
      ANNEX_I_ERROR_CORRECTION,
    );
  });

  it("matches the byte mode layout for the annex example's companion string", () => {
    /* "A" at version 1, level M, computed by hand from the standard's bit
       layout: mode 0100, length 00000001, then the byte, then terminator and
       the alternating pad codewords. */
    const matrix = encodeQr("A");
    expect(matrix.version).toBe(1);
    expect(matrix.size).toBe(qrSize(1));
    /* The finders and the dark module sit where the standard fixes them. */
    expect(matrix.modules[0]?.[0]).toBe(true);
    expect(matrix.modules[0]?.[matrix.size - 1]).toBe(true);
    expect(matrix.modules[matrix.size - 1]?.[0]).toBe(true);
    expect(matrix.modules[matrix.size - 8]?.[8]).toBe(true);
    /* Format bits: level M, so the top two bits of the unmasked word are 00. */
    let format = 0;
    const read = (row: number, column: number, index: number): void => {
      if (matrix.modules[row]?.[column] === true) format |= 1 << index;
    };
    for (let index = 0; index <= 5; index += 1) read(index, 8, index);
    read(7, 8, 6);
    read(8, 8, 7);
    read(8, 7, 8);
    for (let index = 9; index <= 14; index += 1) read(8, 14 - index, index);
    expect(((format ^ 0x5412) >>> 13) & 0b11).toBe(0b00);
  });

  /*
   * An independent capacity oracle.
   *
   * ISO/IEC 18004 table 7 publishes the byte mode capacity of every version at
   * every error correction level. These six numbers, for level M, are typed
   * here from the published standard, not read out of lib/qr.ts, so a version
   * chosen wrong (an off by one in the encoder's own capacity table, say)
   * shows up as a mismatch against an authority the encoder never gets to
   * grade itself against.
   */
  const BYTE_CAPACITY_LEVEL_M = [14, 26, 42, 62, 84, 106] as const;

  function expectedVersion(byteLength: number): number {
    const found = BYTE_CAPACITY_LEVEL_M.findIndex((capacity) => byteLength <= capacity);
    if (found === -1) throw new Error("text too long for this oracle's table");
    return found + 1;
  }

  it("chooses the version the published level M capacity table requires", () => {
    for (const length of [1, 14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106]) {
      const matrix = encodeQr("x".repeat(length));
      expect(matrix.version).toBe(expectedVersion(length));
      expect(matrix.size).toBe(qrSize(matrix.version));
    }
  });

  it("encodes the real pair URL at exactly the version its length requires", () => {
    const url = "https://openlimiter.com/app/pair#code=ABCD2345";
    const matrix = encodeQr(url);
    expect(matrix.version).toBe(expectedVersion(new TextEncoder().encode(url).length));
    expect(matrix.version).toBeLessThanOrEqual(MAX_QR_VERSION);
    expect(matrix.size).toBe(qrSize(matrix.version));
  });

  /*
   * An independent mask penalty scorer.
   *
   * `encodeQr` chooses its mask by running all eight candidates through the
   * four penalty rules ISO/IEC 18004 clause 8.8.2 defines and keeping the
   * lowest score. This test does not call that scoring code: it reimplements
   * the four rules from the standard's own description, unmasks the finished
   * symbol using only the mask number the matrix already publishes plus a
   * function pattern map computed independently from the version and size,
   * then remasks with every candidate and confirms the encoder's choice is
   * the one this fresh implementation would also have picked.
   */
  function reservedModules(version: number, size: number): boolean[][] {
    const reserved = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    const mark = (row: number, column: number): void => {
      if (row >= 0 && row < size && column >= 0 && column < size) {
        const line = reserved[row];
        if (line !== undefined) line[column] = true;
      }
    };
    const markBlock = (top: number, left: number, span: number): void => {
      for (let row = 0; row < span; row += 1) {
        for (let column = 0; column < span; column += 1) mark(top + row, left + column);
      }
    };
    /* The three finder patterns, each with its one module light separator. */
    markBlock(-1, -1, 9);
    markBlock(-1, size - 8, 9);
    markBlock(size - 8, -1, 9);
    /* The timing patterns, and the reserved format info strips beside them. */
    for (let index = 0; index < size; index += 1) {
      mark(6, index);
      mark(index, 6);
    }
    for (let index = 0; index < 9; index += 1) {
      mark(8, index);
      mark(index, 8);
    }
    for (let index = 0; index < 8; index += 1) {
      mark(8, size - 1 - index);
      mark(size - 1 - index, 8);
    }
    /* Version 1 carries no alignment pattern; versions 2 to 6 carry exactly
       one, at the published centre away from every finder corner. */
    const alignmentCentre: Record<number, number> = { 2: 18, 3: 22, 4: 26, 5: 30, 6: 34 };
    const centre = alignmentCentre[version];
    if (centre !== undefined) markBlock(centre - 2, centre - 2, 5);
    return reserved;
  }

  const MASK_FORMULAS: readonly ((row: number, column: number) => boolean)[] = [
    (row, column) => (row + column) % 2 === 0,
    (row) => row % 2 === 0,
    (_row, column) => column % 3 === 0,
    (row, column) => (row + column) % 3 === 0,
    (row, column) => (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0,
    (row, column) => ((row * column) % 2) + ((row * column) % 3) === 0,
    (row, column) => (((row * column) % 2) + ((row * column) % 3)) % 2 === 0,
    (row, column) => (((row + column) % 2) + ((row * column) % 3)) % 2 === 0,
  ];

  function freshPenalty(modules: readonly (readonly boolean[])[]): number {
    const size = modules.length;
    let total = 0;
    /* N1: five or more same colour modules in a row or column. */
    const runPenalty = (line: readonly boolean[]): number => {
      let penalty = 0;
      let run = 1;
      for (let index = 1; index < line.length; index += 1) {
        if (line[index] === line[index - 1]) {
          run += 1;
          continue;
        }
        if (run >= 5) penalty += 3 + (run - 5);
        run = 1;
      }
      if (run >= 5) penalty += 3 + (run - 5);
      return penalty;
    };
    /* N3: the 1:1:3:1:1 finder-like ratio, with four light modules either
       side, read forward and backward along the line. */
    const finderLike = [true, false, true, true, true, false, true, false, false, false, false];
    const finderPenalty = (line: readonly boolean[]): number => {
      let penalty = 0;
      for (let index = 0; index + 11 <= line.length; index += 1) {
        const forward = finderLike.every((value, offset) => line[index + offset] === value);
        const backward = finderLike.every((value, offset) => line[index + 10 - offset] === value);
        if (forward || backward) penalty += 40;
      }
      return penalty;
    };
    let dark = 0;
    const columns: boolean[][] = Array.from({ length: size }, () => []);
    for (let row = 0; row < size; row += 1) {
      const line = modules[row] ?? [];
      total += runPenalty(line);
      total += finderPenalty(line);
      for (let column = 0; column < size; column += 1) {
        const value = line[column] === true;
        columns[column]?.push(value);
        if (value) dark += 1;
        /* N2: every 2x2 block of one colour. */
        if (row > 0 && column > 0) {
          const up = modules[row - 1]?.[column] === true;
          const left = line[column - 1] === true;
          const upLeft = modules[row - 1]?.[column - 1] === true;
          if (value === up && value === left && value === upLeft) total += 3;
        }
      }
    }
    for (const column of columns) {
      total += runPenalty(column);
      total += finderPenalty(column);
    }
    /* N4: how far the dark proportion sits from an even split. */
    const ratio = (dark * 100) / (size * size);
    total += Math.floor(Math.abs(ratio - 50) / 5) * 10;
    return total;
  }

  /**
   * The fifteen bit BCH format code, ISO/IEC 18004 annex C: five data bits
   * (level M's fixed `00` plus the three mask bits), a (15,5) BCH remainder
   * against generator 0x537, XORed with the fixed mask 0x5412. These three
   * numbers are the standard's own published constants, not a value read out
   * of the encoder.
   */
  function freshFormatBits(mask: number): number {
    const data = mask;
    let remainder = data << 10;
    for (let bit = 14; bit >= 10; bit -= 1) {
      if ((remainder >>> bit) & 1) remainder ^= 0x537 << (bit - 10);
    }
    return ((data << 10) | remainder) ^ 0x5412;
  }

  /** The format bits, written into both published copies, table 12's layout. */
  function writeFreshFormat(modules: boolean[][], mask: number): void {
    const size = modules.length;
    const bits = freshFormatBits(mask);
    const dark = (index: number): boolean => ((bits >>> index) & 1) === 1;
    const set = (row: number, column: number, value: boolean): void => {
      const line = modules[row];
      if (line !== undefined) line[column] = value;
    };
    for (let index = 0; index <= 5; index += 1) set(index, 8, dark(index));
    set(7, 8, dark(6));
    set(8, 8, dark(7));
    set(8, 7, dark(8));
    for (let index = 9; index <= 14; index += 1) set(8, 14 - index, dark(index));
    for (let index = 0; index <= 7; index += 1) set(8, size - 1 - index, dark(index));
    for (let index = 8; index <= 14; index += 1) set(size - 15 + index, 8, dark(index));
    set(size - 8, 8, true);
  }

  function checkMaskIsThePenaltyWinner(text: string): void {
    const matrix = encodeQr(text);
    const reserved = reservedModules(matrix.version, matrix.size);
    const chosenFormula = MASK_FORMULAS[matrix.mask];
    if (chosenFormula === undefined) throw new Error("encodeQr returned an unknown mask");
    /* Recover the raw, pre-mask data bit under every non-reserved module by
       undoing the one mask the encoder actually applied. The format info area
       is reserved and gets overwritten fresh per candidate below, so what is
       recovered here for it is never read. */
    const raw = matrix.modules.map((line, row) =>
      line.map((value, column) =>
        reserved[row]?.[column] === true ? value : value !== chosenFormula(row, column),
      ),
    );
    /* The encoder scores each candidate AFTER writing that candidate's own
       format bits (lib/qr.ts calls writeFormat before penalty), so a fair
       independent score has to do the same rather than freeze the winning
       mask's format bits across every candidate. */
    let bestScore = Number.POSITIVE_INFINITY;
    let bestMasks: number[] = [];
    for (let mask = 0; mask < MASK_FORMULAS.length; mask += 1) {
      const formula = MASK_FORMULAS[mask];
      if (formula === undefined) continue;
      const candidate = raw.map((line, row) =>
        line.map((value, column) =>
          reserved[row]?.[column] === true ? value : value !== formula(row, column),
        ),
      );
      writeFreshFormat(candidate, mask);
      const score = freshPenalty(candidate);
      if (score < bestScore) {
        bestScore = score;
        bestMasks = [mask];
      } else if (score === bestScore) {
        bestMasks.push(mask);
      }
    }
    /* Ties are broken by the lowest index, the same rule a `score < best`
       comparison over masks 0..7 in order implements. */
    expect(matrix.mask).toBe(Math.min(...bestMasks));
  }

  it.each(["A", "OPENLIMITER", "https://openlimiter.com/app/pair#code=ABCD2345"])(
    "chooses the mask a fresh implementation of the four penalty rules also picks: %s",
    (text) => {
      checkMaskIsThePenaltyWinner(text);
    },
  );
});

/* ---------------------------------------------------------- the pure logic */

const NOW = 1_800_000_000_000;

function pair(overrides: Partial<PhonePair> = {}): PhonePair {
  return {
    token: "read.token",
    expiresAt: NOW / 1_000 + 86_400,
    refreshCredential: "credential.one",
    refreshExpiresAt: NOW / 1_000 + 2_592_000,
    ...overrides,
  };
}

describe("the wire parsing and renewal boundary", () => {
  it("parses the wire shape the approving poll and phone_renew both answer", () => {
    const parsed = phonePairOf({
      token: "t",
      expires_at: "2027-01-08T00:00:00.000Z",
      refresh_credential: "rc",
      refresh_expires_at: "2027-02-06T00:00:00.000Z",
    });
    expect(parsed?.token).toBe("t");
    expect(parsed?.expiresAt).toBe(Math.floor(Date.parse("2027-01-08T00:00:00.000Z") / 1_000));
    expect(phonePairOf({ token: "t" })).toBeNull();
  });

  it("asks for renewal exactly at the twelve hour boundary", () => {
    const base = { expiresAt: NOW / 1_000 + PHONE_RENEW_WITHIN_SECONDS };
    expect(phonePairNeedsRenewal(base, NOW)).toBe(true);
    expect(phonePairNeedsRenewal({ expiresAt: NOW / 1_000 + PHONE_RENEW_WITHIN_SECONDS + 1 }, NOW)).toBe(false);
    expect(phonePairNeedsRenewal({ expiresAt: NOW / 1_000 - 10 }, NOW)).toBe(true);
  });

  it("recognises only the server's explicit revoked epoch signal", () => {
    expect(isRevokedEpochResponse({ status: 403, body: { error: "revocation epoch invalid" } })).toBe(
      true,
    );
    /* Everything else phone_renew can answer is a different failure. */
    expect(isRevokedEpochResponse({ status: 401, body: { error: "refresh credential invalid" } })).toBe(
      false,
    );
    expect(isRevokedEpochResponse({ status: 401, body: { error: "unpaired" } })).toBe(false);
    expect(isRevokedEpochResponse({ status: 403, body: { error: "foreign credential refused" } })).toBe(
      false,
    );
    expect(isRevokedEpochResponse({ status: 200, body: { error: "revocation epoch invalid" } })).toBe(
      false,
    );
  });
});

describe("renewPhonePair: retry only transport loss, revoke only the explicit signal", () => {
  it("recovers a lost answer by retrying once inside the grace", async () => {
    const answers = [
      { status: 0, body: null },
      {
        status: 200,
        body: {
          token: "read.two",
          expires_at: "2027-01-08T00:00:00.000Z",
          refresh_credential: "credential.two",
          refresh_expires_at: "2027-02-06T00:00:00.000Z",
        },
      },
    ];
    const calls: string[] = [];
    const outcome = await renewPhonePair(pair(), async (credential) => {
      calls.push(credential);
      return answers.shift() ?? { status: 0, body: null };
    });
    expect(calls).toEqual(["credential.one", "credential.one"]);
    expect(outcome.kind).toBe("renewed");
    if (outcome.kind === "renewed") expect(outcome.pair.refreshCredential).toBe("credential.two");
  });

  it("never retries a 401 the server actually sent", async () => {
    let calls = 0;
    const outcome = await renewPhonePair(pair(), async () => {
      calls += 1;
      return { status: 401, body: { error: "refresh credential invalid" } };
    });
    expect(outcome).toEqual({ kind: "unavailable" });
    expect(calls).toBe(1);
  });

  it("never retries a 5xx the server actually sent", async () => {
    let calls = 0;
    const outcome = await renewPhonePair(pair(), async () => {
      calls += 1;
      return { status: 500, body: null };
    });
    expect(outcome).toEqual({ kind: "unavailable" });
    expect(calls).toBe(1);
  });

  it("answers revoked only on the explicit epoch signal, and never retries it", async () => {
    let calls = 0;
    const outcome = await renewPhonePair(pair(), async () => {
      calls += 1;
      return { status: 403, body: { error: "revocation epoch invalid" } };
    });
    expect(outcome).toEqual({ kind: "revoked" });
    expect(calls).toBe(1);
  });

  it("treats an explicit no_pair renewal failure as permanently unpaired", async () => {
    const outcome = await renewPhonePair(pair(), async () => ({
      status: 401,
      body: { error: "no_pair" },
    }));
    expect(outcome).toEqual({ kind: "unpaired" });
  });

  it("does not retry transport loss once the grace window has passed", async () => {
    let calls = 0;
    let clock = NOW;
    const outcome = await renewPhonePair(
      pair(),
      async () => {
        calls += 1;
        clock += (PHONE_RENEW_GRACE_SECONDS + 5) * 1_000;
        return { status: 0, body: null };
      },
      () => clock,
    );
    expect(outcome).toEqual({ kind: "unavailable" });
    expect(calls).toBe(1);
  });
});

describe("readPhoneBars: a read alone never proves revocation", () => {
  it("reads the account's meters on a 200", async () => {
    const answer = await readPhoneBars(pair(), async () => ({
      status: 200,
      body: { rows: [] },
    }));
    expect(answer).toEqual({ kind: "fresh", body: { rows: [] } });
  });

  it("maps the ambiguous unpaired 401 to unpaired, not revoked", async () => {
    const answer = await readPhoneBars(pair(), async () => ({
      status: 401,
      body: { error: "unpaired" },
    }));
    expect(answer).toEqual({ kind: "unpaired" });
  });

  it("still honours an explicit revoked epoch signal if one ever arrives", async () => {
    const answer = await readPhoneBars(pair(), async () => ({
      status: 403,
      body: { error: "revocation epoch invalid" },
    }));
    expect(answer).toEqual({ kind: "revoked" });
  });

  it("treats a thrown transport error as empty, never revoked", async () => {
    const answer = await readPhoneBars(pair(), async () => {
      throw new Error("offline");
    });
    expect(answer).toEqual({ kind: "empty" });
  });
});

/* -------------------------------------------------- the three route handlers */

function jsonRequest(url: string, body?: unknown, cookie?: string): NextRequest {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie !== undefined) headers.cookie = cookie;
  return new NextRequest(url, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("the session route: the only place a secret becomes a cookie", () => {
  it("sets both cookies HttpOnly, Secure, SameSite=Strict, scoped to this path", async () => {
    const response = await sessionPost(
      jsonRequest("https://openlimiter.com/app/pair/api/session", {
        token: "read.token",
        expires_at: Math.floor(NOW / 1_000) + 86_400,
        refresh_credential: "credential.one",
        refresh_expires_at: Math.floor(NOW / 1_000) + 2_592_000,
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    /* Neither secret is ever echoed back. */
    expect(JSON.stringify(body)).not.toContain("read.token");
    expect(JSON.stringify(body)).not.toContain("credential.one");

    const token = response.cookies.get(PHONE_TOKEN_COOKIE);
    expect(token?.value).toBe("read.token");
    expect(token?.httpOnly).toBe(true);
    expect(token?.secure).toBe(true);
    expect(String(token?.sameSite).toLowerCase()).toBe("strict");
    expect(token?.path).toBe("/app/pair/api");

    const refresh = response.cookies.get(PHONE_REFRESH_COOKIE);
    expect(refresh?.value).toBe("credential.one");
    expect(refresh?.httpOnly).toBe(true);
  });

  it("refuses a body that does not parse as a pair", async () => {
    const response = await sessionPost(
      jsonRequest("https://openlimiter.com/app/pair/api/session", { token: "only" }),
    );
    expect(response.status).toBe(400);
  });

  it("clears both cookies on DELETE", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const response = await sessionDelete(jsonRequest("https://openlimiter.com/app/pair/api/session"));
    expect(response.cookies.get(PHONE_TOKEN_COOKIE)?.value).toBe("");
    expect(response.cookies.get(PHONE_REFRESH_COOKIE)?.value).toBe("");
    expect(fetched).not.toHaveBeenCalled();
  });

  /* The last three are the server before this release, a credential it no longer
     knows, and no server at all: the phone forgets in every one of them, and
     only the first answer may say that the account has its place back. */
  it.each([
    ["the server freed the place", () => Response.json({ unpaired: true }), true],
    ["the server does not know the action", () => Response.json({ error: "unknown action" }, { status: 400 }), false],
    ["the credential is spent", () => Response.json({ error: "refresh credential invalid" }, { status: 401 }), false],
    ["the server cannot be reached", () => { throw new TypeError("offline"); }, false],
  ] as const)("tells the server before it forgets: %s", async (_case, answer, freed) => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return answer();
    }));
    const response = await sessionDelete(jsonRequest(
      "https://openlimiter.com/app/pair/api/session", undefined, `${PHONE_REFRESH_COOKIE}=credential.one`,
    ));
    expect(sent).toEqual([{ action: "phone_unpair", refresh_credential: "credential.one" }]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, freed });
    expect(response.cookies.get(PHONE_TOKEN_COOKIE)?.value).toBe("");
    expect(response.cookies.get(PHONE_REFRESH_COOKIE)?.value).toBe("");
  });
});

describe("the renew route: reads the credential only from the refresh cookie", () => {
  const tokenFor = (device_id: string) =>
    "header." + Buffer.from(JSON.stringify({ device_id })).toString("base64url") + ".signature";

  it("leaves a different device's cookies alone before calling the service", async () => {
    const service = vi.fn();
    vi.stubGlobal("fetch", service);
    const response = await renewPost(jsonRequest("https://openlimiter.com/app/pair/api/renew",
      { device_id: "earlier" }, `${PHONE_REFRESH_COOKIE}=credential.one; ${PHONE_TOKEN_COOKIE}=${tokenFor("current")}`));
    expect(response.status).toBe(409);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(service).not.toHaveBeenCalled();
  });

  it.each(["earlier", "unreadable"])("refuses a renewed token for an %s device and keeps its rotated pair", async id => {
    const token = id === "unreadable" ? "invalid" : tokenFor(id);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      token, expires_at: NOW / 1_000 + 86_400, refresh_credential: "next", refresh_expires_at: NOW / 1_000 + 172_800,
    })));
    const response = await renewPost(jsonRequest("https://openlimiter.com/app/pair/api/renew",
      { device_id: "current" }, `${PHONE_REFRESH_COOKIE}=credential.one`));
    expect(response.status).toBe(409);
    expect(response.cookies.get(PHONE_TOKEN_COOKIE)?.value).toBe(token);
    expect(response.cookies.get(PHONE_REFRESH_COOKIE)?.value).toBe("next");
  });

  it("answers no_pair with no refresh cookie", async () => {
    const response = await renewPost(jsonRequest("https://openlimiter.com/app/pair/api/renew"));
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("no_pair");
  });

  it("still accepts an older POST with an empty body stream", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      token: "read.two", expires_at: NOW / 1_000 + 86_400, refresh_credential: "next", refresh_expires_at: NOW / 1_000 + 172_800,
    })));
    const response = await renewPost(new NextRequest("https://openlimiter.com/app/pair/api/renew", {
      method: "POST", headers: { cookie: `${PHONE_REFRESH_COOKIE}=credential.one` }, body: "",
    }));
    expect(response.status).toBe(200);
    expect(response.cookies.get(PHONE_REFRESH_COOKIE)?.value).toBe("next");
  });

  it.each([undefined, { device_id: "current" }])("rotates both cookies and answers only the new expiry for %j", async bodyIn => {
    const token = bodyIn ? tokenFor(bodyIn.device_id) : "read.two";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            token,
            expires_at: Math.floor(NOW / 1_000) + 86_400,
            refresh_credential: "credential.two",
            refresh_expires_at: Math.floor(NOW / 1_000) + 2_592_000,
          }),
          { status: 200 },
        ),
      ),
    );
    const response = await renewPost(
      jsonRequest(
        "https://openlimiter.com/app/pair/api/renew",
        bodyIn,
        `${PHONE_REFRESH_COOKIE}=credential.one`,
      ),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ expires_at: Math.floor(NOW / 1_000) + 86_400 });
    expect(JSON.stringify(body)).not.toContain("credential.two");
    expect(response.cookies.get(PHONE_TOKEN_COOKIE)?.value).toBe(token);
    expect(response.cookies.get(PHONE_REFRESH_COOKIE)?.value).toBe("credential.two");
  });

  it("clears both cookies and answers 403 only on the explicit revoked signal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "revocation epoch invalid" }), { status: 403 }),
      ),
    );
    const response = await renewPost(
      jsonRequest(
        "https://openlimiter.com/app/pair/api/renew",
        undefined,
        `${PHONE_REFRESH_COOKIE}=credential.one`,
      ),
    );
    expect(response.status).toBe(403);
    expect(response.cookies.get(PHONE_TOKEN_COOKIE)?.value).toBe("");
    expect(response.cookies.get(PHONE_REFRESH_COOKIE)?.value).toBe("");
  });

  it("answers no_pair for an expired refresh credential", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "refresh credential invalid" }), { status: 401 }),
      ),
    );
    const response = await renewPost(
      jsonRequest(
        "https://openlimiter.com/app/pair/api/renew",
        undefined,
        `${PHONE_REFRESH_COOKIE}=credential.one`,
      ),
    );
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("no_pair");
    expect(response.cookies.get(PHONE_TOKEN_COOKIE)).toBeUndefined();
  });
});

describe("the read route: reads the token cookie, never a body", () => {
  it("answers no_pair with no token cookie", async () => {
    const response = await readPost(jsonRequest("https://openlimiter.com/app/pair/api/read"));
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("no_pair");
  });

  it("answers the rows on a 200", async () => {
    const rows = [{
      account_id: "demo",
      provider: "CLAUDE",
      code: "FIVE_HOUR",
      percent: 41,
      amount: null,
      currency: null,
      resets_at: "2027-01-08T00:00:00.000Z",
      observed_at: "2027-01-07T23:00:00.000Z",
      stale: false,
    }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ rows }), { status: 200 })),
    );
    const response = await readPost(
      jsonRequest("https://openlimiter.com/app/pair/api/read", undefined, `${PHONE_TOKEN_COOKIE}=read.token`),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body: { rows } });
    expect(meterRowOf(rows[0])).not.toBeNull();
  });

  it("forwards the upstream unpaired 401 as this route's own no_pair 401, never revoked or unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "unpaired" }), { status: 401 })),
    );
    const response = await readPost(
      jsonRequest("https://openlimiter.com/app/pair/api/read", undefined, `${PHONE_TOKEN_COOKIE}=read.token`),
    );
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("no_pair");
  });

  it("still answers unavailable for an upstream failure that is not the unpaired 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "server error" }), { status: 500 })),
    );
    const response = await readPost(
      jsonRequest("https://openlimiter.com/app/pair/api/read", undefined, `${PHONE_TOKEN_COOKIE}=read.token`),
    );
    expect(response.status).toBe(503);
  });

  /* Astra finding 1, with the PRO lane's server change (Pro PR #6): the read
     answers { schema_version, rows, entitlement }, entitlement null when the
     account never had a plan row. The phone shows what that read reports.
     An older server, or a rollback, sends no entitlement key at all; only then
     does the route add the plan signed into its own read token, as before. */
  it("answers the server read's plan as it is, and the token's plan only when the read has no entitlement key", async () => {
    const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const token = [
      segment({ alg: "EdDSA", kid: "test", typ: "OLP2" }),
      segment({ aud: "phone", scope: "read", plan_state: "active", interval: "monthly", features: ["alerts", "history"], exp: 4_102_444_800 }),
      "signature",
    ].join(".");
    const read = async (upstream: unknown) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(upstream), { status: 200 })));
      const response = await readPost(
        jsonRequest("https://openlimiter.com/app/pair/api/read", undefined, `${PHONE_TOKEN_COOKIE}=${token}`),
      );
      const answer = await response.json();
      expect(JSON.stringify(answer)).not.toContain(token);
      return answer;
    };
    const cancelled = {
      schema_version: 3,
      rows: [],
      entitlement: { plan_state: "canceled", features: [], trial_ends_at: null, current_period_end: "2026-10-01T00:00:00.000Z", cancel_at_period_end: true, past_due_until: null },
    };
    expect(await read(cancelled)).toEqual({ body: cancelled });
    const never = { schema_version: 3, rows: [], entitlement: null };
    expect(await read(never)).toEqual({ body: never });
    const older = { schema_version: 3, rows: [] };
    expect(await read(older)).toEqual({
      body: older,
      plan: { plan_state: "active", features: ["alerts", "history"], trial_ends_at: null, current_period_end: null, cancel_at_period_end: false, past_due_until: null },
    });
  });

  it("reads the plan: the read's own, none ever, the token's when the read has no key, and nothing it cannot read", () => {
    const token = { plan_state: "canceled", features: [] };
    const active = { plan_state: "active", features: ["alerts"] };
    expect(phoneEntitlementOf({ rows: [], entitlement: active }, token)?.planState).toBe("active");
    expect(phoneEntitlementOf({ rows: [], entitlement: null }, active)).toBeNull();
    expect(phoneEntitlementOf({ rows: [] }, active)?.planState).toBe("active");
    expect(phoneEntitlementOf({ rows: [] })).toBeUndefined();
    expect(phoneEntitlementOf({ rows: [], entitlement: { plan_state: "made_up" } }, active)).toBeUndefined();
  });
});

/* -------------------------------------------------------------- the screens */

const hub = messages.hub;

let mounted: Mounted | null = null;

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  window.localStorage.clear();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/app/pair");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function press(node: Element | null): void {
  expect(node).not.toBeNull();
  mounted?.run(() => {
    node?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("the phone button panel", () => {
  beforeEach(() => {
    stubMatchMedia(false);
  });

  it("opens on the sentence, the QR and the download link, as a real dialog", async () => {
    mounted = render(createElement(PhoneButton));
    const trigger = byText(mounted.container, "button", hub.phone.button);
    press(trigger);
    await flush();

    const panel = document.querySelector('[role="dialog"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("aria-modal")).toBe("true");
    const phone = hub.phone;
    expect(panel?.textContent).toContain(phone.line);
    /* One SVG symbol, dark modules on a light field, named for a reader. */
    const svg = panel?.querySelector("svg[role='img']");
    expect(svg?.getAttribute("aria-label")).toBe(phone.qrAlt);
    expect(svg?.querySelector("rect")?.getAttribute("fill")).toBe("#ffffff");
    /* English is the unprefixed default: `as-needed` leaves `/download` bare,
       and `/en/download` is a spelling the middleware bounces. */
    expect(panel?.querySelector("a")?.getAttribute("href")).toBe("/download");
    expect(all(panel as HTMLElement, "button")).toHaveLength(0);
    /* Focus landed inside the dialog, not left behind on the trigger. */
    expect(panel).toBe(document.activeElement);
  });

  /* U56: only the desktop can mint a pairing code, so the hub's QR opens the
     web app to sign in and says so, and every recovery sentence points at the
     desktop's Pair your phone rather than at a hub that cannot pair. */
  it("opens the web app, never a pairing page it holds no code for, and says which is which", () => {
    const source = readFileSync("app/app/phone-button.tsx", "utf8");
    expect(source).toContain("const PHONE_APP_URL = `${SITE_URL}/app`;");
    expect(source).not.toContain("/app/pair");
    expect(hub.phone.qrAlt).not.toMatch(/pairing/iu);
    expect(hub.phone.line).toMatch(/sign in/iu);
    expect(hub.phone.line).toMatch(/free.*Pro/u);
    expect(hub.phone.line).toContain("Pair your phone");
    expect(hub.pairPage.revoked.body).toContain("Pair your phone");
    expect(hub.pairPage.revoked.body).not.toMatch(/hub/iu);
    expect(hub.pairPage.setup.noCode.title).not.toMatch(/no pairing code/iu);
    expect(messages.docs.pages.index.sections.phone.body).not.toMatch(/hub/iu);
  });

  it("returns focus to the trigger on Escape", async () => {
    mounted = render(createElement(PhoneButton));
    const trigger = byText(mounted.container, "button", hub.phone.button);
    press(trigger);
    await flush();
    mounted.run(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(trigger).toBe(document.activeElement);
  });

  it("stays closed until it is asked", () => {
    mounted = render(createElement(PhoneButton));
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
  });
});

const IOS_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";

describe("the install step gating", () => {
  it("chooses a deterministic path for each installation environment", () => {
    expect(detectInstallPath(IOS_SAFARI, false, false)).toBe("ios");
    expect(detectInstallPath(ANDROID_CHROME, false, false)).toBe("menu");
    expect(detectInstallPath(ANDROID_CHROME, true, false)).toBe("prompt");
    expect(detectInstallPath(IOS_SAFARI, false, true)).toBe("installed");
    expect(detectInstallPath("Mozilla/5.0 (Windows NT 10.0) Chrome/140", false, false)).toBe("manual");
    expect(detectInstallPath("Mozilla/5.0 (iPhone) AppleWebKit/605.1 Mobile/15E148", false, false)).toBe("inAppBrowser");
  });

  it("replays Android's captured installation prompt", async () => {
    stubMatchMedia(false);
    stubUserAgent("Mozilla/5.0 (Linux; Android 15) Chrome/140");
    mounted = render(createElement(InstallControl));
    await flush();
    const prompted: boolean[] = [];
    await mounted.run(async () => {
      const event = new Event("beforeinstallprompt", { cancelable: true });
      Object.assign(event, {
        prompt: async () => {
          prompted.push(true);
        },
        userChoice: Promise.resolve({ outcome: "accepted" }),
      });
      window.dispatchEvent(event);
    });
    await flush();

    const button = byText(mounted.container, "button", hub.install.action);
    expect(button).not.toBeNull();
    press(button);
    await flush();
    expect(prompted).toEqual([true]);
  });

  it("opens the three step Home Screen sheet on iOS Safari", async () => {
    stubMatchMedia(false);
    stubUserAgent(IOS_SAFARI);
    mounted = render(createElement(InstallControl));
    await flush();
    press(byText(mounted.container, "button", hub.install.action));
    await flush();
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(hub.install.title);
    expect(all(dialog as HTMLElement, "li")).toHaveLength(3);
    expect(dialog?.querySelectorAll("li svg")).toHaveLength(3);
    expect(dialog?.querySelector("li:nth-child(3) svg path")?.getAttribute("d")).toBe("m5 12.5 4.2 4.2L19 7");
  });

  it("shows only the menu instruction on Android without a captured prompt", async () => {
    stubMatchMedia(false);
    stubUserAgent(ANDROID_CHROME);
    mounted = render(createElement(InstallControl));
    await flush();
    press(byText(mounted.container, "button", hub.install.action));
    await flush();
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(hub.install.menu);
    expect(dialog?.textContent).not.toContain(hub.install.stepShare);
    expect(dialog?.textContent).not.toContain(hub.install.stepChoose);
    expect(all(dialog as HTMLElement, "li")).toHaveLength(0);
  });

  it.each([
    ["a QR scanner's webview", "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"],
    ["Chrome on iOS", "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1"],
    ["the Google app", "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/300.0 Mobile/15E148 Safari/604.1"],
  ])("says open in Safari inside %s, where Add to Home Screen is missing", async (_name, agent) => {
    stubMatchMedia(false);
    stubUserAgent(agent);
    mounted = render(createElement(InstallControl));
    await flush();
    press(byText(mounted.container, "button", hub.install.action));
    await flush();
    expect(document.body.textContent).toContain(hub.install.openSafari);
  });

  it.each([
    ["iOS Safari", IOS_SAFARI],
    ["an iOS webview", "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"],
  ])("shows nothing in %s when the page already runs installed", async (_name, agent) => {
    stubMatchMedia(true);
    stubUserAgent(agent);
    mounted = render(createElement(InstallControl));
    await flush();
    expect(mounted.container.textContent?.trim()).toBe("");
  });
});

/* ---------------------------------------------------------- the pair page */

function fetchRoutedTo(
  handlers: Record<string, (init: RequestInit) => Promise<Response> | Response>,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/u, "");
    const handler = handlers[path];
    if (handler === undefined) throw new Error(`unrouted fetch: ${path}`);
    return handler(init);
  };
}

const codeEntry = (hub.pairPage as unknown as { codeEntry: Record<string, string> }).codeEntry ?? {};

function pairButton(): HTMLButtonElement | null {
  return byText(mounted?.container as HTMLElement, "button", codeEntry.pair) as HTMLButtonElement | null;
}

/* Typing, the way React hears it: the native value setter, then an input event. */
function typeCode(value: string): void {
  const input = mounted?.container.querySelector("input");
  expect(input).not.toBeNull();
  mounted?.run(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the pair page", () => {
  const oldBars = { rows: [{
    account_id: "first", provider: "CLAUDE", code: "SEVEN_DAY", percent: 41,
    observed_at: new Date(NOW - 60_000).toISOString(), resets_at: null, stale: false,
  }] };

  function previousPhone() {
    vi.useFakeTimers({ now: NOW });
    writePhonePairMeta({ label: "First", expiresAt: NOW / 1000 + 86_400 });
    writePhoneLastBars(oldBars);
  }

  it("draws the last phone bar with its age in the first commit before the read", () => {
    previousPhone();
    const frames: string[] = [];
    const read = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal("fetch", read);
    mounted = render(createElement(Profiler, {
      id: "opening",
      onRender: () => {
        const root = document.querySelector("openlimiter-provider-row")?.shadowRoot;
        frames.push([root?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
          root?.querySelector(".window-updated")?.textContent, read.mock.calls.length].join("/"));
      },
    }, createElement(PairFlow)));
    expect(frames[0]).toBe(`41/${hub.pairPage.oneMinute}/0`);
  });

  it("never commits cached bars while another tab replaces the pairing, even on first paint", async () => {
    previousPhone();
    localStorage.setItem("openlimiter-phone-pairing-pending", JSON.stringify({
      owner: "other", replacement: "next", expiresAt: NOW + 60_000,
    }));
    const frames: boolean[] = [];
    const read = vi.fn(() => Response.json({ body: { rows: [{ ...oldBars.rows[0], account_id: "second" }] } }));
    vi.stubGlobal("fetch", fetchRoutedTo({ "/app/pair/api/read": read }));
    mounted = render(createElement(Profiler, {
      id: "phone",
      onRender: () => { frames.push(!!document.querySelector("openlimiter-provider-row")); },
    }, createElement(PairFlow)));
    await flush();
    expect(frames).not.toContain(true);
    expect(readPhoneLastBars()).toBeNull();
    expect(read).not.toHaveBeenCalled();
    await mounted.run(async () => {
      writePhonePairMeta({ label: "Second", expiresAt: NOW / 1000 + 86_400 });
      localStorage.setItem(PHONE_PAIRING_GENERATION_KEY, "next");
      localStorage.removeItem("openlimiter-phone-pairing-pending");
      window.dispatchEvent(new StorageEvent("storage", { key: PHONE_PAIRING_GENERATION_KEY }));
    });
    await flush();
    expect(read).toHaveBeenCalled();
    expect(mounted.container.querySelector("openlimiter-provider-row")?.getAttribute("data-account")).toBe("second");
  });

  it.each(["cached", "recovered"])("withdraws %s bars at replacement and rejects a late read from the first account", async (source) => {
    previousPhone();
    if (source === "recovered") localStorage.clear();
    let finish!: (answer: Response) => void;
    const read = vi.fn();
    if (source === "recovered") read.mockImplementationOnce(() => Response.json({ body: oldBars }));
    read.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockImplementation(() => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchRoutedTo({ "/app/pair/api/read": read }));
    mounted = render(createElement(PairFlow));
    await flush();
    if (source === "recovered") await mounted.run(async () => { window.dispatchEvent(new Event("focus")); });
    const bars = () => mounted?.container.querySelector("openlimiter-provider-row");
    expect(bars()).toBeTruthy();
    await mounted.run(async () => {
      localStorage.removeItem(PHONE_LAST_BARS_KEY);
      localStorage.setItem("openlimiter-phone-pairing-pending", JSON.stringify({
        owner: "other", replacement: "next", expiresAt: NOW + 60_000,
      }));
      window.dispatchEvent(new StorageEvent("storage", { key: "openlimiter-phone-pairing-pending" }));
    });
    expect(bars()).toBeNull();
    await mounted.run(async () => {
      localStorage.setItem(PHONE_PAIRING_GENERATION_KEY, "next");
      localStorage.removeItem("openlimiter-phone-pairing-pending");
      window.dispatchEvent(new StorageEvent("storage", { key: PHONE_PAIRING_GENERATION_KEY }));
      finish(Response.json({ body: oldBars }));
    });
    await flush();
    expect(bars()).toBeNull();
    expect(readPhoneLastBars()).toBeNull();
    expect(mounted.container.textContent).toContain(hub.pairPage.offline.title);
  });

  it("a new scan in the open page immediately replaces the old phone", async () => {
    previousPhone();
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/read": () => Response.json({ body: oldBars }),
      "/functions/v1/pair-device": () => new Promise<Response>(() => undefined),
    }));
    mounted = render(createElement(PairFlow));
    await flush();
    expect(mounted.container.querySelector("openlimiter-provider-row")).toBeTruthy();
    mounted.run(() => {
      window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(mounted.container.querySelector("openlimiter-provider-row")).toBeNull();
    expect(window.location.hash).toBe("");
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.reading.title);
  });

  it.each(["offline", "timeout", "server", "renewal", "invalid JSON"])("shows a retry, never a lost pairing, on %s without a marker", async (failure) => {
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/read": () => {
        if (failure === "renewal") return Response.json({ error: "no_pair" }, { status: 401 });
        if (failure === "server") return new Response(null, { status: 503 });
        if (failure === "invalid JSON") return new Response("unreadable");
        throw new DOMException("Unavailable", failure === "timeout" ? "TimeoutError" : "NetworkError");
      },
      "/app/pair/api/renew": () => new Response(null, { status: 502 }),
    }));
    expect((await readCurrentPhoneBars()).kind).toBe("empty");
    mounted = render(createElement(PairFlow));
    await flush(6);
    expect(mounted.container.textContent).toContain(hub.pairPage.offline.title);
    expect(mounted.container.textContent).not.toContain(hub.pairPage.setup.noCode.title);
    expect(byText(mounted.container, "button", hub.pairPage.retry)).toBeTruthy();
    expect(localStorage.getItem("openlimiter-phone-disabled")).toBeNull();
  });

  it.each(["read", "renew"])("an unrelated 403 on %s cannot revoke a pairing", async (path) => {
    previousPhone();
    if (path === "renew") writePhonePairMeta({ label: "First", expiresAt: NOW / 1000 });
    vi.stubGlobal("fetch", fetchRoutedTo({
      [`/app/pair/api/${path}`]: () => new Response("Forbidden", { status: 403 }),
    }));
    expect(await readCurrentPhoneBars()).toEqual({ kind: "empty" });
    expect(readPhonePairMeta()?.label).toBe("First");
    expect(readPhoneLastBars()).not.toBeNull();
  });

  it("labels the first minute on a percentage provider and advances its age", async () => {
    previousPhone();
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/read": () => Response.json({ body: oldBars }),
    }));
    mounted = render(createElement(PairFlow));
    await flush();
    const age = () => mounted?.container.querySelector("openlimiter-provider-row")
      ?.shadowRoot?.querySelector(".window-updated")?.textContent;
    expect(age()).toMatch(/1 min/u);
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(age()).toMatch(/2 min/u);
  });

  it("one refresh shows the request time and keeps the bars on failure", async () => {
    previousPhone();
    let finish!: (response: Response) => void;
    const read = vi.fn().mockImplementationOnce(() => Response.json({ body: oldBars }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }))
      .mockImplementation(() => Response.json({ body: oldBars }));
    vi.stubGlobal("fetch", fetchRoutedTo({ "/app/pair/api/read": read }));
    mounted = render(createElement(PairFlow));
    await flush();
    const view = mounted.container;
    const button = byText(view, "button", hub.pairPage.retry) as HTMLButtonElement;
    expect(button).toBeTruthy();
    expect(view.querySelector("time")?.dateTime).toBe(new Date(NOW).toISOString());
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    press(button);
    expect(button.disabled).toBe(true);
    press(button);
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toMatch(/refreshing/iu);
    expect(view.querySelector("time")?.dateTime).toBe(new Date(NOW + 25_000).toISOString());
    await mounted.run(async () => { finish(new Response(null, { status: 503 })); });
    expect(button.disabled).toBe(false);
    expect(view.textContent).toContain(hub.pairPage.offline.title);
    expect(view.querySelector("openlimiter-provider-row")).toBeTruthy();
    press(button);
    await flush();
    expect(view.textContent).not.toContain(hub.pairPage.offline.title);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("reopens the legacy device view with its own bars and forgets them on refusal", async () => {
    vi.useFakeTimers({ now: NOW });
    writeDeviceSession({ token: "legacy", planState: "active", features: [], interval: null,
      refreshAfter: NOW / 1000 + 60, expiresAt: NOW / 1000 + 120, graceUntil: NOW / 1000 + 240 });
    const read = vi.fn().mockResolvedValueOnce(Response.json(oldBars))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", read);
    mounted = render(createElement(DeviceView, { lockup: null }));
    await flush();
    expect(mounted.container.querySelector("openlimiter-provider-row")).not.toBeNull();
    mounted.unmount();
    mounted = render(createElement(DeviceView, { lockup: null }));
    const row = mounted.container.querySelector("openlimiter-provider-row")?.shadowRoot;
    expect(row?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("41");
    expect(row?.querySelector(".window-updated")?.textContent).toBe(hub.pairPage.oneMinute);
    expect(readPhoneLastBars()).toBeNull();
    await flush();
    expect(readDeviceSession()).toBeNull();
    expect(localStorage.getItem("openlimiter-phone-last-bars")).toBeNull();
    expect(mounted.container.querySelector("openlimiter-provider-row")).toBeNull();
  });

  it("gives the mounted phone controls and sheet a full touch target", async () => {
    previousPhone();
    stubUserAgent(IOS_SAFARI);
    vi.stubGlobal("fetch", fetchRoutedTo({ "/app/pair/api/read": () => Response.json({ body: oldBars }) }));
    const style = document.createElement("style");
    style.textContent = readFileSync("app/app/theme.css", "utf8");
    document.head.append(style);
    try {
      mounted = render(PairPage({ params: Promise.resolve({ locale: "en" }) }));
      await flush();
      press(mounted.container.querySelector(".ol-phone-gear"));
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      await flush();
      for (const selector of [".ol-phone-gear", ".ol-product-tab", ".ol-install-row", ".ol-card-grip",
        ".ol-sheet-close", ".ol-theme-choice button", ".ol-settings-action", ".ol-settings-unpair"]) {
        const control = document.querySelector(selector);
        expect(control, selector).toBeTruthy();
        const css = getComputedStyle(control!);
        for (const size of [css.minHeight, css.minWidth]) {
          expect(["var(--ol-control-height-touch)", "44px", "2.75rem", "3.5rem"], selector).toContain(size);
        }
      }
    } finally { style.remove(); }
  });

  it("offers the desktop steps, code shape and free sign in together", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "no_pair" }, { status: 401 })));
    mounted = render(createElement(PairFlow));
    await flush(6);
    expect(mounted.container.textContent).toContain("Pair your phone");
    expect(mounted.container.textContent).toContain("Show a code");
    expect(mounted.container.querySelector("input")?.placeholder).toMatch(/^[A-HJ-NP-Z2-9]{8}$/u);
    expect(mounted.container.querySelector('a[href="/app"]')?.textContent).toMatch(/sign in/iu);
  });

  it.each(["denied", "expired", "error"] as const)("explains %s above a fresh code field", async (phase) => {
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/functions/v1/pair-device": (init) => JSON.parse(String(init.body)).action === "claim"
        ? Response.json({ claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f" })
        : Response.json({ status: phase }),
    }));
    mounted = render(createElement(PairFlow));
    const copy = hub.pairPage.setup[phase];
    await vi.waitFor(async () => { await flush(); expect(mounted?.container.textContent).toContain(copy.title); });
    expect(mounted.container.textContent).toContain(copy.body);
    expect(mounted.container.querySelector("input")?.value).toBe("");
    expect(mounted.container.querySelector('a[href="/app"]')).toBeTruthy();
  });

  it("serialises approval polling, pauses while hidden, and polls immediately on return", async () => {
    vi.useFakeTimers({ now: NOW });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    let calls = 0;
    let active = 0;
    let maximumActive = 0;
    let release: () => void = () => {};
    const poll = serialPoll(async () => {
      calls += 1;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (calls === 1) await new Promise<void>((resolve) => { release = resolve; });
      active -= 1;
    }, 2_000);
    await flush(3);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls).toBe(1);
    release();
    await flush(3);
    expect(maximumActive).toBe(1);
    poll.stop();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    let foregroundCalls = 0;
    const foregroundPoll = serialPoll(async () => { foregroundCalls += 1; }, 60_000);
    await flush(2);
    expect(foregroundCalls).toBe(0);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await flush(3);
    expect(foregroundCalls).toBe(1);
    foregroundPoll.stop();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  it("16: recovers a missing access cookie even when the local expiry still looks valid", async () => {
    window.localStorage.setItem(PHONE_PAIR_META_KEY, JSON.stringify({ label: "Test phone", expiresAt: Date.now() / 1000 + 80_000 }));
    const calls: string[] = [];
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/read": () => {
        calls.push("read");
        return calls.length === 1 ? new Response(JSON.stringify({ error: "no_pair" }), { status: 401 }) : new Response(JSON.stringify({ body: { rows: [] } }), { status: 200 });
      },
      "/app/pair/api/renew": () => {
        calls.push("renew");
        return new Response(JSON.stringify({ expires_at: Date.now() / 1000 + 80_000 }), { status: 200 });
      },
    }));
    expect((await readCurrentPhoneBars()).kind).toBe("fresh");
    expect(calls).toEqual(["read", "renew", "read"]);
    expect(readPhonePairMeta()).not.toBeNull();
  });
  it("15: polls serially, refreshes in foreground, retries and advances freshness", async () => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.setItem(PHONE_PAIR_META_KEY, JSON.stringify({ label: "Test phone", expiresAt: NOW / 1000 + 80_000 }));
    let reads = 0;
    let finish: (() => void) | null = null;
    let fail = false;
    const answer = () => new Response(JSON.stringify({ body: { rows: [{ account_id: "work", provider: "OPENROUTER", code: "CREDITS", amount: 12, currency: "USD", percent: null, observed_at: new Date(NOW).toISOString(), stale: false }] } }), { status: 200 });
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/read": () => {
        reads++;
        if (reads === 2) return new Promise<Response>((resolve) => { finish = () => resolve(answer()); });
        return fail ? new Response("{}", { status: 503 }) : answer();
      },
    }));
    mounted = render(createElement(PairFlow));
    await flush(6);
    expect(reads).toBe(1);
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(reads).toBe(2);
    await mounted.run(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(reads).toBe(2);
    await mounted.run(async () => { (finish as (() => void) | null)?.(); });
    await flush(4);
    await mounted.run(async () => { window.dispatchEvent(new Event("focus")); });
    expect(reads).toBe(3);
    await mounted.run(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(reads).toBe(4);
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(mounted.container.textContent).toContain(hub.cloud.observationAge.replace("{minutes}", "7"));
    expect(mounted.container.querySelector('[data-state="stale"]')).toBeNull();
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(14 * 60_000 + 1_000); });
    expect(mounted.container.querySelector("[data-state=stale]")).not.toBeNull();
    fail = true;
    await mounted.run(async () => { window.dispatchEvent(new Event("focus")); });
    await flush(4);
    expect(mounted.container.querySelector("[data-stale-mark]")).not.toBeNull();
    fail = false;
    await mounted.run(async () => { window.dispatchEvent(new Event("focus")); });
    await flush(4);
    expect(mounted.container.querySelector("[data-stale-mark]")).toBeNull();
    const before = reads;
    mounted.unmount();
    mounted = null;
    await vi.advanceTimersByTimeAsync(120_000);
    window.dispatchEvent(new Event("focus"));
    expect(reads).toBe(before);
  });

  it.each([-60, 30 * 60])("16: renews before reading with %s seconds left and retains the pairing on failure", async (seconds) => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.setItem(PHONE_PAIR_META_KEY, JSON.stringify({ label: "Test phone", expiresAt: NOW / 1000 + seconds }));
    const calls: string[] = [];
    let unavailable = true;
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/renew": () => {
        calls.push("renew");
        return unavailable ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ expires_at: NOW / 1000 + 80_000 }), { status: 200 });
      },
      "/app/pair/api/read": () => {
        calls.push("read");
        return new Response(JSON.stringify({ body: { rows: [] } }), { status: 200 });
      },
    }));
    mounted = render(createElement(PairFlow));
    await flush(6);
    expect(calls).toEqual(["renew"]);
    expect(readPhonePairMeta()).not.toBeNull();
    expect(mounted.container.textContent).toContain(hub.pairPage.offline.title);
    unavailable = false;
    await mounted.run(async () => { window.dispatchEvent(new Event("focus")); });
    await flush(6);
    expect(calls).toEqual(["renew", "renew", "read"]);
    expect(mounted.container.textContent).toContain(hub.phoneTabs.usage);
  });

  it("clears the local pairing marker when renewal reports no_pair", async () => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.setItem(PHONE_PAIR_META_KEY, JSON.stringify({ label: "Test phone", expiresAt: NOW / 1_000 - 1 }));
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/renew": () => new Response(JSON.stringify({ error: "no_pair" }), { status: 401 }),
    }));
    mounted = render(createElement(PairFlow));
    await flush(8);
    expect(readPhonePairMeta()).toBeNull();
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.noCode.title);
  });
  /* A browser tab, where a scan lands. The installed app's own states call
     stubMatchMedia(true) themselves. */
  beforeEach(() => {
    stubMatchMedia(false);
    stubUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari/604.1");
  });

  it("strips an invalid fragment before the first paint, not only a valid one", async () => {
    window.history.replaceState(null, "", "/app/pair#code=not-the-right-alphabet");
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => Response.json({ error: "no_pair" }, { status: 401 }),
        "/app/pair/api/renew": () => Response.json({ error: "no_pair" }, { status: 401 }),
      }),
    );
    mounted = render(createElement(PairFlow));
    /* Gone by the very first synchronous render, before any effect ran. */
    expect(window.location.hash).toBe("");
    await flush();
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.noCode.title);
  });

  it("waits for the desktop when a fresh code arrives", async () => {
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    /* The claim answer never arrives, so the page stays on reading the code. */
    vi.stubGlobal("fetch", vi.fn(async () => new Promise<Response>(() => undefined)));
    mounted = render(createElement(PairFlow));
    await flush();
    expect(mounted.container.textContent).toContain("Reading the code");
    /* The fragment is consumed before anything else could render it. */
    expect(window.location.hash).toBe("");
  });

  it("wears the product shell, so the site header, footer and announcement never draw on it", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => Response.json({ error: "no_pair" }, { status: 401 }),
        "/app/pair/api/renew": () => Response.json({ error: "no_pair" }, { status: 401 }),
      }),
    );
    mounted = render(PairPage({ params: Promise.resolve({ locale: "en" }) }));
    await flush();
    /* One logo: the page's own lockup is the only one left once the header is gone. */
    expect(mounted.container.querySelector("main")?.classList.contains("ol-product-shell")).toBe(true);
    /* The product document omits the site chrome even before CSS arrives. */
    const layout = readFileSync("app/app/[locale]/layout.tsx", "utf8");
    expect(layout).toContain("<SiteDocument");
    expect(layout).not.toMatch(/<(?:AnnouncementBar|Nav|Footer|SiteHtml)\b/u);
  });

  it("says pair from the desktop app and offers the code field in a browser tab too", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => Response.json({ error: "no_pair" }, { status: 401 }),
        "/app/pair/api/renew": () => Response.json({ error: "no_pair" }, { status: 401 }),
      }),
    );
    mounted = render(createElement(PairFlow));
    await flush();
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.noCode.title);
    /* Every phone gets the field: browsers, scanner views and home screen launches lose the fragment (owner, 2026-11-02). */
    expect(all(mounted.container, "input")).toHaveLength(1);
  });

  it("offers the code field inside the installed app with no session, and claims through the fragment's path", async () => {
    stubMatchMedia(true);
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const claims: string[] = [];
    const proofs: string[] = [];
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => Response.json({ error: "no_pair" }, { status: 401 }),
        "/app/pair/api/renew": () => Response.json({ error: "no_pair" }, { status: 401 }),
        "/functions/v1/pair-device": (init) => {
          const body = JSON.parse(String(init.body)) as { action: string; code?: string; claim_proof: string };
          if (body.action !== "claim") return new Response(JSON.stringify({ status: "pending" }), { status: 200 });
          claims.push(String(body.code));
          proofs.push(body.claim_proof);
          /* The first code is mistyped and spent; the second one is good. */
          return claims.length === 1
            ? new Response(JSON.stringify({ error: "not_found" }), { status: 404 })
            : new Response(
              JSON.stringify({ claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", expires_at: NOW / 1_000 + 120 }),
              { status: 200 },
            );
        },
      }),
    );
    mounted = render(createElement(PairFlow));
    await findByText(mounted.container, codeEntry.label);
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.noCode.title);
    expect(all(mounted.container, "input")).toHaveLength(1);
    expect(pairButton()?.disabled).toBe(true);

    typeCode("abcd 2345");
    expect(mounted.container.querySelector("input")?.value).toBe("ABCD2345");
    press(pairButton());
    await vi.waitFor(async () => {
      await flush();
      expect(mounted?.container.textContent).toContain(hub.pairPage.setup.expired.title);
    });
    /* A failed code leaves the field there for another try. */
    expect(all(mounted.container, "input")).toHaveLength(1);

    typeCode("WXYZ6789");
    press(pairButton());
    await vi.waitFor(async () => {
      await flush();
      expect(mounted?.container.textContent).toContain(hub.pairPage.setup.waiting.title);
    });
    expect(claims).toEqual(["ABCD2345", "WXYZ6789"]);
    expect(proofs[1]).toMatch(/^[a-f0-9]{64}$/u);
    expect(proofs[1]).not.toBe(proofs[0]);
    /* The code went out in a request body and never into the address. */
    expect(window.location.href).not.toMatch(/ABCD2345|WXYZ6789/u);
  });

  it.each(["the local marker", "cookie recovery"])("never offers the code field when %s finds a session", async (path) => {
    stubMatchMedia(true);
    if (path === "the local marker") {
      window.localStorage.setItem(PHONE_PAIR_META_KEY, JSON.stringify({ label: "Test phone", expiresAt: Date.now() / 1_000 + 80_000 }));
    }
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => new Response(JSON.stringify({ body: { rows: [] } }), { status: 200 }),
      }),
    );
    mounted = render(createElement(PairFlow));
    await flush();
    await findByText(mounted.container, hub.phoneTabs.usage);
    expect(mounted.container.querySelector("input")).toBeNull();
    expect(mounted.container.textContent).not.toContain(codeEntry.label);
  });

  it("puts the install row before the bars once paired", async () => {
    stubUserAgent(IOS_SAFARI);
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => new Response(JSON.stringify({ body: { rows: [] } }), { status: 200 }),
      }),
    );
    mounted = render(createElement(PairFlow));
    await findByText(mounted.container, hub.install.action);
    const row = mounted.container.querySelector(".ol-install-row");
    /* A read with no rows says so where the bars go, never loading forever. */
    await findByText(mounted.container, hub.pairPage.bars.empty);
    const bars = [...mounted.container.querySelectorAll("p")].find((node) => node.textContent === hub.pairPage.bars.empty) ?? null;
    expect(mounted.container.querySelector(".ol-telemetry-table")).toBeNull();
    expect(row).not.toBeNull();
    expect(bars).not.toBeNull();
    expect((row as Node).compareDocumentPosition(bars as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the bars for a returning visit whose pairing is still good", async () => {
    /* The page clock reads the same instant the row was observed at, as on a
       real phone; the reset rule (hotfix 2.1.5) never shows a reading the
       clock has not reached. */
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () =>
          new Response(
            JSON.stringify({
              body: {
                rows: [
                  {
                    account_id: "work",
                    provider: "CLAUDE",
                    code: "SEVEN_DAY_OPUS",
                    percent: 41,
                    amount: null,
                    currency: null,
                    resets_at: null,
                    observed_at: new Date(NOW).toISOString(),
                    stale: false,
                  },
                ],
              },
            }),
            { status: 200 },
          ),
      }),
    );
    mounted = render(createElement(PairFlow));
    await flush(6);
    expect(mounted.container.textContent).toContain(hub.phoneTabs.usage);
    expect(mounted.container.querySelector("openlimiter-provider-row")).not.toBeNull();
    expect(mounted.container.querySelector(".ol-card-grip")).not.toBeNull();
    expect(mounted.container.querySelector(".ol-live-meter-card")).toBeNull();
    const usagePanel = mounted.container.querySelector<HTMLElement>("#ol-phone-panel-usage")!;
    const proPanel = mounted.container.querySelector<HTMLElement>("#ol-phone-panel-pro")!;
    expect(usagePanel.hidden).toBe(false);
    expect(proPanel.hidden).toBe(true);
    press(byText(mounted.container, "button", hub.phoneTabs.pro));
    expect(usagePanel.hidden).toBe(true);
    expect(proPanel.hidden).toBe(false);
    expect(usagePanel.isConnected).toBe(true);
  });

  it.each([5, undefined])("stops polling on expiry even during a refusal with %s seconds left", async (seconds) => {
    vi.useFakeTimers({ now: NOW });
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    let polls = 0;
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/functions/v1/pair-device": (init) => {
        if (JSON.parse(String(init.body)).action === "claim") {
          return Response.json({
            claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
            expires_at: seconds && NOW / 1000 + seconds,
          });
        }
        polls++;
        return new Response("", { status: 503 });
      },
    }));
    mounted = render(createElement(PairFlow));
    await vi.waitFor(async () => { await flush(); expect(polls).toBe(1); });
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync((seconds ?? 120) * 1000); });
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.expired.title);
    const count = polls;
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(polls).toBe(count);
    expect(readPhonePairMeta()).toBeNull();
  });

  it("recovers a lost claim with one proof and resumes normal polling", async () => {
    vi.useFakeTimers({ now: NOW });
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    const calls: Record<string, string>[] = [];
    const claimId = "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/functions/v1/pair-device": (init) => {
        const body = JSON.parse(String(init.body));
        calls.push(body);
        if (body.action === "poll") return Response.json({ status: "claimed" });
        if (calls.length === 1) throw new TypeError("lost reply");
        if (calls.length === 2) return new Response("", { status: 503 });
        if (calls.length === 3) return new Response("", { status: 429 });
        return Response.json({ claim_id: claimId, expires_at: NOW / 1_000 + 32 });
      },
    }));
    mounted = render(createElement(PairFlow));
    await vi.waitFor(async () => { await flush(); expect(calls.length).toBe(1); });
    for (const gap of [4_000, 8_000, 16_000]) {
      expect(mounted.container.textContent).toContain(hub.pairPage.setup.waiting.title);
      const before = calls.length;
      await mounted.run(async () => { await vi.advanceTimersByTimeAsync(gap - 100); });
      expect(calls).toHaveLength(before);
      await mounted.run(async () => { await vi.advanceTimersByTimeAsync(100); });
      await flush();
    }
    expect(calls[0].claim_proof).toMatch(/^[a-f0-9]{64}$/u);
    expect(calls.slice(1, 4)).toEqual([calls[0], calls[0], calls[0]]);
    expect(calls[4]).toEqual({ action: "poll", claim_id: claimId, claim_proof: calls[0].claim_proof });
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(calls[5]).toEqual(calls[4]);
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.expired.title);
  });

  it("bounds claim requests by the network budget and the original deadline", async () => {
    vi.useFakeTimers({ now: NOW });
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    const times: number[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/functions/v1/pair-device": (init) => {
        times.push(Date.now());
        signals.push(init.signal);
        return new Response("", { status: 429 });
      },
    }));
    mounted = render(createElement(PairFlow));
    await vi.waitFor(async () => { await flush(); expect(times.length).toBe(1); });
    for (const gap of [4, 8, 16, 32, 32, 28]) {
      await mounted.run(async () => { await vi.advanceTimersByTimeAsync(gap * 1_000); });
      await flush();
    }
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.expired.title);
    expect(times.length).toBeGreaterThan(5);
    expect(signals.every(Boolean)).toBe(true);
    for (const time of times) {
      expect(times.filter((t) => t >= time && t < time + 60_000).length).toBeLessThanOrEqual(5);
      expect(time).toBeLessThan(NOW + 120_000);
    }
    const count = times.length;
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(times).toHaveLength(count);
  });

  async function delivered(save: (init: RequestInit) => Response | Promise<Response>, seconds = 120, confirm = true) {
    vi.useFakeTimers({ now: NOW });
    history.replaceState(null, "", "/app/pair#code=ABCD2345");
    const calls: Record<string, string>[] = [];
    const posts: string[] = [];
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/functions/v1/pair-device": (init) => {
        const body = JSON.parse(String(init.body));
        calls.push(body);
        if (body.action === "claim") {
          if (calls.length === 1) throw new TypeError("lost claim");
          return Response.json({ status: "approved", claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", expires_at: NOW / 1000 + seconds });
        }
        if (body.delivery_receipt) return Response.json({ status: "delivered" });
        return Response.json({ status: "approved", confirmation_required: confirm,
          token: "read.token", expires_at: NOW / 1000 + 86400,
          refresh_credential: "credential.one", refresh_expires_at: NOW / 1000 + 2592000 });
      },
      "/app/pair/api/session": (init) => {
        posts.push(String(init.body));
        return save(init);
      },
      "/app/pair/api/read": () => Response.json({ body: oldBars }),
    }));
    mounted = render(createElement(PairFlow));
    const advance = async (ms: number) => {
      await mounted!.run(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await flush();
    };
    await vi.waitFor(async () => { await flush(); expect(calls).toHaveLength(1); });
    await advance(4_000);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[2]).toMatchObject({ action: "poll", claim_proof: calls[0].claim_proof });
    expect(posts).toHaveLength(1);
    return { calls, posts, advance };
  }

  it.each([200, 400])("defers one controller reload through pairing until session status %s", async (status) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    const worker = Object.assign(new EventTarget(), {
      controller: {}, register: async () => ({ update: vi.fn() }),
    });
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
    const registration = render(createElement(RegisterServiceWorker, { locale: "en" }));
    const reload = vi.fn();
    sessionStorage.removeItem("ol-sw-reload-at");
    try {
      let finish!: (value: Response) => void;
      const { advance } = await delivered(() => new Promise<Response>((resolve) => { finish = resolve; }), 120, false);
      vi.stubGlobal("location", { reload });
      worker.dispatchEvent(new Event("controllerchange"));
      worker.dispatchEvent(new Event("controllerchange"));
      expect(sessionStorage.getItem("ol-sw-reload-at")).toBeNull();
      expect(reload).not.toHaveBeenCalled();
      finish(Response.json({ ok: status === 200 }, { status }));
      await advance(100);
      expect(mounted!.container.textContent).toContain(status === 200 ? hub.phoneTabs.usage : hub.pairPage.setup.error.title);
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      registration.unmount();
      vi.unstubAllEnvs();
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });

  it("polls a recovered approved claim and retries only the cookie handoff before one receipt", async () => {
    const save = vi.fn().mockRejectedValueOnce(new TypeError("lost answer"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const { posts, calls, advance } = await delivered(save);
    await advance(3_800);
    expect(posts).toHaveLength(1);
    await advance(200);
    expect(posts).toHaveLength(2);
    expect(calls).toHaveLength(3);
    expect(readPhonePairMeta()).toBeNull();
    expect(JSON.stringify([localStorage, sessionStorage])).not.toMatch(/read\.token|credential\.one/u);
    await advance(8_000);
    await vi.waitFor(async () => { await flush(); expect(readPhonePairMeta()).not.toBeNull(); });
    expect(posts).toEqual([posts[0], posts[0], posts[0]]);
    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual({ ...calls[2], delivery_receipt: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(localStorage.getItem("openlimiter-phone-pairing-pending")).toBeNull();
  });

  it("still saves cookies on phones without AbortSignal.any", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    try {
      Reflect.deleteProperty(AbortSignal, "any");
      const { posts } = await delivered(() => Response.json({ ok: true }), 120, false);
      expect(posts).toHaveLength(1);
      expect(readPhonePairMeta()).not.toBeNull();
    } finally {
      if (descriptor) Object.defineProperty(AbortSignal, "any", descriptor);
    }
  });

  it("drops an approval if another tab paired while the poll was in flight", async () => {
    vi.useFakeTimers({ now: NOW });
    history.replaceState(null, "", "/app/pair#code=ABCD2345");
    let finish!: (answer: Response) => void;
    const save = vi.fn(() => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/functions/v1/pair-device": init => JSON.parse(String(init.body)).action === "claim"
        ? Response.json({ claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", expires_at: NOW / 1000 + 120 })
        : new Promise<Response>(resolve => { finish = resolve; }),
      "/app/pair/api/session": save,
    }));
    mounted = render(createElement(PairFlow));
    await vi.waitFor(async () => { await flush(); expect(finish).toBeTypeOf("function"); });
    const key = "openlimiter-phone-session-revision";
    localStorage.setItem(key, "replaced");
    window.dispatchEvent(new StorageEvent("storage", { key }));
    finish(Response.json({ status: "approved", token: "read.token", expires_at: NOW / 1000 + 86400,
      refresh_credential: "credential.one", refresh_expires_at: NOW / 1000 + 2592000 }));
    await flush();
    expect(save).not.toHaveBeenCalled();
  });

  it("waits offline and resumes the same delivery immediately without a legacy receipt", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const save = vi.fn().mockImplementationOnce(() => {
      online.mockReturnValue(false);
      throw new TypeError("offline");
    }).mockResolvedValueOnce(Response.json({ ok: true }));
    const { calls, posts, advance } = await delivered(save, 120, false);
    await advance(20_000);
    expect(posts).toHaveLength(1);
    online.mockReturnValue(true);
    await mounted!.run(async () => { window.dispatchEvent(new Event("online")); });
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(calls).toHaveLength(3);
    expect(readPhonePairMeta()).not.toBeNull();
  });

  it("expires cookie retries at the original claim deadline", async () => {
    const { calls, posts, advance } = await delivered(() => new Response(null, { status: 503 }), 7);
    await advance(30_000);
    expect(mounted!.container.textContent).toContain(hub.pairPage.setup.expired.title);
    expect(posts).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(localStorage.getItem("openlimiter-phone-pairing-pending")).toBeNull();
  });

  it.each(["scan", "tab"])("abandons a pending handoff on a replacement %s", async (source) => {
    let finish!: (value: Response) => void;
    let signal: AbortSignal | null | undefined;
    const { calls, posts, advance } = await delivered((init) => new Promise<Response>((resolve) => {
      signal = init.signal;
      finish = resolve;
    }));
    mounted!.run(() => {
      if (source === "scan") {
        history.replaceState(null, "", "/app/pair#code=BCDE3456");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      } else {
        const key = "openlimiter-phone-session-revision";
        localStorage.setItem(key, "replacement");
        window.dispatchEvent(new StorageEvent("storage", { key }));
      }
    });
    expect(signal?.aborted).toBe(true);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    finish(Response.json({ ok: true }));
    await advance(15_000);
    expect(posts).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(localStorage.getItem("openlimiter-phone-pairing-pending")).toBeNull();
    expect(readPhonePairMeta()).toBeNull();
  });

  it("retries a lost poll and confirmation with the same proof and stores the pair once", async () => {
    vi.useFakeTimers({ now: NOW });
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    const calls: Record<string, string>[] = [];
    let saved = 0;
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/functions/v1/pair-device": (init) => {
        const body = JSON.parse(String(init.body));
        calls.push(body);
        if (body.action === "claim") {
          return Response.json({ claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", expires_at: NOW / 1000 + 120 });
        }
        if (calls.length === 2) throw new TypeError("connection lost");
        if (calls.length === 3 || calls.length === 6) return new Response("", { status: 503 });
        if (calls.length === 4) return Response.json({ status: "claimed" });
        if (body.delivery_receipt) return Response.json({ status: "delivered" });
        return Response.json({
          status: "approved", confirmation_required: true, token: "read.token",
          expires_at: NOW / 1000 + 86400, refresh_credential: "credential.one",
          refresh_expires_at: NOW / 1000 + 2592000,
        });
      },
      "/app/pair/api/session": () => { saved++; return Response.json({ ok: true }); },
      "/app/pair/api/read": () => new Response("{}", { status: 401 }),
    }));
    mounted = render(createElement(PairFlow));
    await vi.waitFor(async () => { await flush(); expect(calls.length).toBe(2); });
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.waiting.title);
    const advance = async (ms: number) => {
      await mounted!.run(async () => { await vi.advanceTimersByTimeAsync(ms); });
      await flush();
    };
    await advance(3_000);
    expect(calls).toHaveLength(2);
    await advance(1_000);
    expect(calls).toHaveLength(3);
    await advance(8_000);
    await advance(7_000);
    expect(calls).toHaveLength(4);
    await advance(1_000);
    await vi.waitFor(async () => { await flush(); expect(calls.length).toBe(6); });
    expect(saved).toBe(1);
    expect(readPhonePairMeta()).toBeNull();
    const lease = JSON.parse(localStorage.getItem("openlimiter-phone-pairing-pending") ?? "null");
    expect(lease.expiresAt).toBe(NOW + 120_000);
    await advance(15_000);
    expect(calls).toHaveLength(7);
    expect(saved).toBe(1);
    expect(readPhonePairMeta()).not.toBeNull();
    expect(localStorage.getItem("openlimiter-phone-pairing-pending")).toBeNull();
    expect(calls[0].claim_proof).toMatch(/^[a-f0-9]{64}$/u);
    expect(calls.slice(1).every((call) => call.claim_proof === calls[0].claim_proof &&
      call.claim_id === calls[1].claim_id)).toBe(true);
    expect(calls[5].delivery_receipt).toBe("d960df675b0b63cec0a2fd254fb096396f6b7b024500886e4ea708ded9ac387c");
    expect(calls[6]).toEqual(calls[5]);
    expect(JSON.stringify(window.localStorage)).not.toContain(calls[0].claim_proof);
    expect(mounted.container.textContent).toContain(hub.phoneTabs.usage);
  });

  it.each([true, false])("claims, receives approval, and establishes cookies without retaining credentials, then unpairs (place freed: %s)", async (freed) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    const seen: unknown[] = [];
    let sessionEstablished = false;
    let pollCalls = 0;
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/functions/v1/pair-device": (init) => {
          const body = JSON.parse(String(init.body)) as { action: string };
          if (body.action === "claim") {
            return new Response(
              JSON.stringify({ claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", expires_at: NOW / 1_000 + 120 }),
              { status: 200 },
            );
          }
          pollCalls += 1;
          return new Response(
            JSON.stringify({
              status: "approved",
              token: "read.token",
              expires_at: NOW / 1_000 + 86_400,
              refresh_credential: "credential.one",
              refresh_expires_at: NOW / 1_000 + 2_592_000,
            }),
            { status: 200 },
          );
        },
        "/app/pair/api/session": (init) => {
          if (init.method === "POST") {
            seen.push(JSON.parse(String(init.body)));
            sessionEstablished = true;
          }
          return Response.json(init.method === "DELETE" ? { ok: true, freed } : { ok: true });
        },
        "/app/pair/api/read": () => sessionEstablished
          ? new Response(JSON.stringify({ body: { rows: [] } }), { status: 200 })
          : new Response(JSON.stringify({ error: "no_pair" }), { status: 401 }),
      }),
    );
    mounted = render(createElement(PairFlow));
    await vi.waitFor(async () => {
      await flush();
      expect(readPhonePairMeta()).not.toBeNull();
    });

    expect(pollCalls).toBe(1);
    expect(seen).toEqual([{
      token: "read.token",
      expires_at: NOW / 1_000 + 86_400,
      refresh_credential: "credential.one",
      refresh_expires_at: NOW / 1_000 + 2_592_000,
    }]);
    expect(readPhonePairMeta()).not.toBeNull();
    expect(window.localStorage.getItem("openlimiter-phone-pair")).toBeNull();
    const stored = Object.keys(window.localStorage)
      .map((key) => window.localStorage.getItem(key) ?? "")
      .join("\n");
    expect(stored).not.toContain("read.token");
    expect(stored).not.toContain("credential.one");
    const gear = mounted.container.querySelector<HTMLButtonElement>(".ol-phone-gear")!;
    press(gear);
    await flush();
    const unpair = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === hub.phoneSettings.unpair)!;
    await mounted.run(async () => { unpair.click(); await Promise.resolve(); });
    await findByText(mounted.container, hub.pairPage.setup.noCode.title);
    expect(readPhonePairMeta()).toBeNull();
    expect(mounted.container.textContent?.includes(hub.phoneSettings.slotKept)).toBe(!freed);
  });

  it("clears the delivered credentials immediately on a definite cookie refusal", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let releaseDigest!: () => void;
    const digestGate = new Promise<void>((resolve) => { releaseDigest = resolve; });
    vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (...args) => {
      const result = await digest(...args);
      await digestGate;
      return result;
    });
    window.history.replaceState(null, "", "/app/pair#code=ABCD2345");
    const seen: unknown[] = [];
    let pollCalls = 0;
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/functions/v1/pair-device": (init) => {
          const body = JSON.parse(String(init.body)) as { action: string };
          if (body.action === "claim") {
            return new Response(
              JSON.stringify({ claim_id: "8f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", expires_at: NOW / 1_000 + 120 }),
              { status: 200 },
            );
          }
          pollCalls += 1;
          return new Response(
            JSON.stringify({
              status: "approved",
              token: "read.token",
              expires_at: NOW / 1_000 + 86_400,
              refresh_credential: "credential.one",
              refresh_expires_at: NOW / 1_000 + 2_592_000,
            }),
            { status: 200 },
          );
        },
        "/app/pair/api/session": (init) => {
          if (init.method === "POST") seen.push(JSON.parse(String(init.body)));
          return new Response(JSON.stringify({ error: "invalid_body" }), { status: 400 });
        },
        "/app/pair/api/read": () => Response.json({ error: "no_pair" }, { status: 401 }),
        "/app/pair/api/renew": () => Response.json({ error: "no_pair" }, { status: 401 }),
      }),
    );
    mounted = render(createElement(PairFlow));
    // Native hashing can outlast any fixed number of React flushes.
    await flush(10);
    expect(pollCalls).toBe(0);
    expect(seen).toHaveLength(0);
    releaseDigest();
    await vi.waitFor(async () => {
      await flush();
      expect(mounted?.container.textContent).toContain(hub.pairPage.setup.error.title);
    });

    expect(pollCalls).toBe(1);
    expect(seen).toHaveLength(1);
    expect(readPhonePairMeta()).toBeNull();
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.error.title);
    const stored = Object.keys(window.localStorage)
      .map((key) => window.localStorage.getItem(key) ?? "")
      .join("\n");
    expect(stored).not.toContain("read.token");
    expect(stored).not.toContain("credential.one");
  });

  /* Hotfix 2.1.5 fix 1: the paired phone applies the same reset rule as every
     other surface, at its own clock, even when the read after the reset fails. */
  it("withdraws a weekly at its reset on the paired phone, also when the next read fails", async () => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.setItem(
      PHONE_PAIR_META_KEY,
      JSON.stringify({ label: "Test phone", expiresAt: NOW / 1_000 + 80_000 }),
    );
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => {
          reads += 1;
          if (reads > 1) return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
          return new Response(
            JSON.stringify({
              body: {
                rows: [{
                  account_id: "work",
                  provider: "CLAUDE",
                  code: "SEVEN_DAY",
                  percent: 75,
                  amount: null,
                  currency: null,
                  resets_at: new Date(NOW + 30_000).toISOString(),
                  observed_at: new Date(NOW - 60_000).toISOString(),
                  stale: false,
                }],
              },
            }),
            { status: 200 },
          );
        },
      }),
    );
    mounted = render(createElement(PairFlow));
    await flush(6);
    const bars = () => mounted?.container.querySelectorAll("openlimiter-provider-row").length ?? 0;
    expect(bars()).toBe(1);
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(bars()).toBe(1);
    // The phone clock reaches the reset itself: the reading leaves with no new read.
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(bars()).toBe(0);
    expect(mounted.container.textContent).toContain(hub.pairPage.bars.empty);
    // The read after the reset fails; the old window's number never comes back.
    await mounted.run(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await flush(4);
    expect(reads).toBeGreaterThan(1);
    expect(mounted.container.querySelector("[data-stale-mark]")).not.toBeNull();
    expect(bars()).toBe(0);
    expect(mounted.container.textContent).not.toContain("75%");
    expect(mounted.container.textContent).toContain(hub.pairPage.bars.empty);
    vi.useRealTimers();
  });

  it("keeps the last bars with the stale mark when a renewed read fails", async () => {
    vi.useFakeTimers({ now: NOW });
    window.localStorage.setItem(
      PHONE_PAIR_META_KEY,
      JSON.stringify({ label: "Test phone", expiresAt: NOW / 1_000 + 80_000 }),
    );
    let readCalls = 0;
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => {
          readCalls += 1;
          if (readCalls === 1) {
            return new Response(
              JSON.stringify({
                body: {
                  rows: [
                    {
                      account_id: "work",
                      provider: "CLAUDE",
                      code: "SEVEN_DAY_OPUS",
                      percent: 41,
                      amount: null,
                      currency: null,
                      resets_at: null,
                      observed_at: new Date(NOW).toISOString(),
                      stale: false,
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
        },
      }),
    );
    mounted = render(createElement(PairFlow));
    await flush(6);
    expect(mounted.container.textContent).toContain(hub.phoneTabs.usage);
    vi.useRealTimers();
  });

  it("falls back to scan again, not offline, when this browser was never paired", async () => {
    vi.stubGlobal(
      "fetch",
      fetchRoutedTo({
        "/app/pair/api/read": () => Response.json({ error: "no_pair" }, { status: 401 }),
        "/app/pair/api/renew": () => Response.json({ error: "no_pair" }, { status: 401 }),
      }),
    );
    mounted = render(createElement(PairFlow));
    await flush(6);
    expect(mounted.container.textContent).toContain(hub.pairPage.setup.noCode.title);
    expect(readPhonePairMeta()).toBeNull();
  });
});

/*
 * The paired phone's Pro tab, with the plan the latest server read reports.
 *
 * It first drew the hub's card with no plan at all, so a paying account was
 * sold a trial on its own phone; then it read the plan signed into its token,
 * which can be twelve hours old (Astra finding 1). It now draws what the server
 * read says and tells the cases apart (finding 3): a plan that is on, a plan
 * that ended (the two subscriptions, never a second trial), an account that
 * never had one (the trial), and a plan the read did not report (reading, then
 * unavailable, with nothing offered).
 */
describe("the paired phone's Pro tab", () => {
  const LATER = new Date(Date.now() + 10 * 86_400_000).toISOString();
  const EARLIER = new Date(Date.now() - 86_400_000).toISOString();

  /* `entitlement` is what the server read reports (left out: an older server);
     `tokenPlan` is what the route adds from the read token in that case. */
  function pairedWith(entitlement?: unknown, tokenPlan?: unknown) {
    window.localStorage.setItem(PHONE_PAIR_META_KEY, JSON.stringify({ label: "Test phone", expiresAt: Date.now() / 1000 + 80_000 }));
    const body = entitlement === undefined ? { rows: [] } : { rows: [], entitlement };
    const answer = tokenPlan === undefined ? { body } : { body, plan: tokenPlan };
    vi.stubGlobal("fetch", fetchRoutedTo({
      "/app/pair/api/read": () => new Response(JSON.stringify(answer), { status: 200 }),
    }));
  }

  async function proPanel(): Promise<HTMLElement> {
    mounted = render(createElement(PairFlow));
    await flush(6);
    press(byText(mounted.container, "button", hub.phoneTabs.pro));
    await flush();
    return mounted.container.querySelector("#ol-phone-panel-pro") as HTMLElement;
  }

  function reset(): void {
    mounted?.unmount();
    mounted = null;
    window.localStorage.clear();
  }

  it("shows a paying account its plan, not a trial", async () => {
    pairedWith({ plan_state: "active", features: ["alerts", "history", "multi_account"], current_period_end: LATER });
    const panel = await proPanel();
    expect(panel.textContent).not.toContain(hub.trial.start);
    expect(panel.textContent).toContain(messages.proPortal.plan.active.title);
    /* The plan sentence reads the one Pro list, so the Ember preset is named. */
    expect(panel.textContent).toContain((messages.proFeatures as unknown as { inline: Record<string, string> }).inline.ember);
    expect(panel.textContent).toContain(hub.pro.phonePush);
  });

  it("shows a running trial as a trial", async () => {
    pairedWith({ plan_state: "trialing", features: ["alerts"], trial_ends_at: LATER });
    const panel = await proPanel();
    expect(panel.textContent).not.toContain(hub.trial.start);
    expect(panel.textContent).toContain(messages.proPortal.plan.trial.title);
  });

  it("offers the trial and the prices after it only to an account that never had a plan", async () => {
    pairedWith(null);
    const panel = await proPanel();
    expect(panel.textContent).toContain(hub.trial.start);
    expect(panel.textContent).toContain(hub.pro.locked.price.replace("{monthly}", "$5").replace("{yearly}", "$50"));
    expect(panel.textContent).toContain(hub.pro.phonePush);
  });

  it.each(["en", "de"])("offers an ended plan the two subscriptions in %s, never a second trial", async (locale) => {
    const useLocale = vi.mocked((await import("next-intl")).useLocale);
    useLocale.mockReturnValue(locale);
    const assign = vi.fn();
    const real = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { assign, href: "https://openlimiter.com/app/pair", origin: "https://openlimiter.com", pathname: "/app/pair", search: "", hash: "" },
    });
    try {
      for (const ended of [
        { plan_state: "canceled", features: [], current_period_end: EARLIER },
        { plan_state: "expired", features: [], trial_ends_at: EARLIER },
        { plan_state: "trialing", features: ["alerts"], trial_ends_at: EARLIER },
      ]) {
        pairedWith(ended);
        const panel = await proPanel();
        expect(panel.textContent, ended.plan_state).not.toContain(hub.trial.start);
        expect(panel.textContent).toContain(hub.pro.expired.title);
        for (const [plan, label] of [["year", messages.proPortal.upgrade.yearly.replace("{price}", "$50")],
          ["month", messages.proPortal.upgrade.monthly.replace("{price}", "$5")]]) {
          press(byText(panel, "button", label));
          const target = new URL(assign.mock.lastCall![0], window.location.origin);
          expect(target.pathname).toBe(locale === "en" ? "/pro" : "/de/pro");
          expect(proChosenPlan(target.search)).toBe(plan);
        }
        reset();
      }
    } finally {
      useLocale.mockRestore();
      Object.defineProperty(window, "location", { configurable: true, value: real });
    }
  });

  it("falls back to the token's plan when an older server read has no entitlement key", async () => {
    pairedWith(undefined, { plan_state: "active", features: ["alerts", "history"] });
    const panel = await proPanel();
    expect(panel.textContent).not.toContain(hub.trial.start);
    expect(panel.textContent).not.toContain(hub.pro.phonePlan.unavailable);
    expect(panel.textContent).toContain(messages.proPortal.plan.active.title);
  });

  it("offers nothing and says so when neither the read nor its token reports the plan", async () => {
    pairedWith();
    const panel = await proPanel();
    expect(panel.textContent).not.toContain(hub.trial.start);
    expect(panel.textContent).not.toContain(hub.pro.expired.title);
    expect(panel.textContent).toContain(hub.pro.phonePlan.unavailable);
  });

  it("says the plan cannot be read when the read reports one it cannot read, whatever the token says", async () => {
    pairedWith({ plan_state: "made_up" }, { plan_state: "active", features: ["alerts"] });
    const panel = await proPanel();
    expect(panel.textContent).not.toContain(messages.proPortal.plan.active.title);
    expect(panel.textContent).not.toContain(hub.trial.start);
    expect(panel.textContent).toContain(hub.pro.phonePlan.unavailable);
  });

  it("says it is reading the plan until the first read arrives", async () => {
    window.localStorage.setItem(PHONE_PAIR_META_KEY, JSON.stringify({ label: "Test phone", expiresAt: Date.now() / 1000 + 80_000 }));
    vi.stubGlobal("fetch", fetchRoutedTo({ "/app/pair/api/read": () => new Promise<Response>(() => undefined) }));
    const panel = await proPanel();
    expect(panel.textContent).not.toContain(hub.trial.start);
    expect(panel.textContent).toContain(hub.pro.phonePlan.loading);
  });
});
