"use client";

import type { Session, SupabaseClient } from "@/lib/account-sdk";
import { NextIntlClientProvider, useMessages, useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { Locale } from "@/i18n/locales";
import { storedAccountId } from "@/lib/account-storage";
import {
  canExport,
  deleteAccount,
  EXPORT_SECTIONS,
  exportAccount,
  forgetAccount,
  readDeletionStatus,
  type AccountCopy,
  type CopyRefusal,
  type DeletionStatus,
  type ExportRow,
  type Removed,
} from "@/lib/account-rights";
import { clearIntent } from "@/lib/pending-intent";
import { AUTHOR_EMAIL } from "@/lib/site";
import de from "@/messages/de.json";
import en from "@/messages/en.json";
import es from "@/messages/es.json";
import ja from "@/messages/ja.json";
import ptBr from "@/messages/pt-BR.json";
import { DocLink } from "./docs/prose";
import { SignInCard } from "./sign-in-card";
import { Button, SectionPanel } from "./ui";

/**
 * "Your data", the last section of the account page: a copy of everything, and
 * the deletion of the account.
 *
 * It loads after the page and brings its own words, because the page is served
 * to everybody and this is pressed about once in the life of an account.
 */

const copies = {
  en: en.accountData, de: de.accountData, es: es.accountData, ja: ja.accountData, "pt-BR": ptBr.accountData,
};

function Words({ locale, children }: { locale: Locale; children: ReactNode }) {
  const page = useMessages();
  const messages = useMemo(() => ({ ...page, accountData: copies[locale] }), [page, locale]);
  return <NextIntlClientProvider locale={locale} messages={messages}>{children}</NextIntlClientProvider>;
}

interface Props {
  client: SupabaseClient;
  session: Session;
  locale: Locale;
  keepSignedIn: boolean;
  onKeepSignedInChange: (next: boolean) => Promise<boolean>;
  onRemoved: (state: Removed) => void;
}

export function AccountData(props: Props): ReactNode {
  return <Words locale={props.locale}><YourData {...props} /></Words>;
}

/** What the page shows once the account is gone, or on its way out. */
export function AccountRemoved({ state, locale }: { state: Removed; locale: Locale }): ReactNode {
  return <Words locale={locale}><Goodbye state={state} /></Words>;
}

function Goodbye({ state }: { state: Removed }) {
  const t = useTranslations("accountData.removed");
  const removal = typeof state === "string" ? state : state.state;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <div data-account-removed="" className="mx-auto w-full max-w-md">
      <SectionPanel>
        <h1 ref={title} tabIndex={-1} className="text-xl font-medium tracking-tight text-heading outline-none">
          {t(`${removal}.title`)}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          {t(typeof state === "string" ? `${state}.body` : "clearBrowser")}
        </p>
      </SectionPanel>
    </div>
  );
}

const mail = (chunks: ReactNode) => <DocLink href={`mailto:${AUTHOR_EMAIL}`}>{chunks}</DocLink>;

type Copy =
  | { kind: "idle" }
  | { kind: "busy"; step: number; rows: number; until?: Date }
  | { kind: "ready"; name: string; url: string; sections: AccountCopy }
  | { kind: "refused"; reason: CopyRefusal };

function YourData({ client, session, locale, keepSignedIn, onKeepSignedInChange, onRemoved }: Props) {
  const t = useTranslations("accountData");
  const portal = useTranslations("proPortal");
  const { id: userId, email } = session.user;
  const [copyable, setCopyable] = useState<boolean | null>(null);
  const [status, setStatus] = useState<DeletionStatus | "missing" | "unavailable" | null>(null);
  const [copy, setCopy] = useState<Copy>({ kind: "idle" });
  /* The way back from a sign in elsewhere (lib/pending-intent.ts) opens the dialog it left. */
  const [open, setOpen] = useState(() => new URLSearchParams(window.location.search).get("data") === "delete");
  const mounted = useRef(true);
  const reading = useRef(0);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("data")) {
      url.searchParams.delete("data");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    /* Whoever this section belongs to has left the page: nothing is saved in their name after that. */
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    void canExport(client).then((known) => { if (live) setCopyable(known); });
    return () => { live = false; };
  }, [client]);

  const readStatus = useCallback(async () => {
    const turn = ++reading.current;
    const next = await readDeletionStatus(client, userId);
    if (turn === reading.current) setStatus(next);
  }, [client, userId]);
  /* A new sign in brings a new token, and with it a new answer to how fresh it is. */
  useEffect(() => {
    void readStatus();
    return () => { reading.current += 1; };
  }, [readStatus, session.access_token]);

  useEffect(() => {
    if (copy.kind !== "ready") return;
    const check = () => { if (storedAccountId() !== userId) setCopy({ kind: "idle" }); };
    window.addEventListener("storage", check);
    return () => {
      window.removeEventListener("storage", check);
      URL.revokeObjectURL(copy.url);
    };
  }, [copy, userId]);

  async function saveCopy() {
    const result = await exportAccount(client, userId, (step, rows, until) => {
      if (mounted.current) setCopy({ kind: "busy", step, rows, until });
      return mounted.current;
    });
    if (result === null || !mounted.current) return;
    if (!result.ok) {
      setCopy({ kind: "refused", reason: result.reason });
      return;
    }
    const now = new Date();
    const day = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
    const file = JSON.stringify({ exported_at: now.toISOString(), sections: result.sections }, null, 2);
    if (storedAccountId() !== userId) return setCopy({ kind: "refused", reason: "signedOut" });
    const name = `openlimiter-data-${day}.json`;
    const url = URL.createObjectURL(new Blob([file], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: name }).click();
    setCopy({ kind: "ready", name, url, sections: result.sections });
  }

  if (copyable === null || status === null) {
    return <Section><p role="status" className="mt-2 text-sm text-muted">{portal("loading")}</p></Section>;
  }
  if (typeof status === "object" && status.pending) {
    return <Section><p className="mt-2 text-sm leading-relaxed text-body">{t("pending")}</p></Section>;
  }
  /* A server without the deletion refuses the question before it can say 404, so the export speaks for both. */
  const deletable = typeof status === "object" || (copyable && status !== "missing");
  const download = <Download copy={copy} locale={locale} onStart={() => void saveCopy()} />;

  return (
    <Section>
      {copyable && (
        <div className="mt-5">
          <h3 className="text-sm font-medium text-heading">{t("copy.title")}</h3>
          <p className="mb-4 mt-1 text-sm leading-relaxed text-muted">{t("copy.body")}</p>
          {download}
          {copy.kind === "ready" && <Tables sections={copy.sections} />}
        </div>
      )}
      {deletable && (
        <div className="mt-6 border-t border-hairline pt-6">
          <h3 className="text-sm font-medium text-heading">{t("remove.title")}</h3>
          <p className="mt-1 text-sm leading-relaxed text-muted">{t("remove.body")}</p>
          <Button className="mt-4 min-h-control-touch" onClick={() => setOpen(true)}>{t("remove.start")}</Button>
        </div>
      )}
      <p className={`text-sm leading-relaxed text-muted ${copyable || deletable ? "mt-6 border-t border-hairline pt-6" : "mt-2"}`}>
        {t.rich("email", { mail, address: AUTHOR_EMAIL })}
      </p>
      {deletable && open && (
        <RemoveDialog
          status={status}
          address={email ?? portal("account.noEmail")}
          download={copyable ? download : null}
          copying={copy.kind === "busy"}
          readStatus={readStatus}
          remove={async () => {
            const answer = await deleteAccount(client, userId);
            if (answer === "deleted" || answer === "in_progress") {
              const cleanup = await forgetAccount(client, userId);
              const owner = storedAccountId();
              if (cleanup === "changed" || (owner && owner !== userId)) return null;
              if (mounted.current) onRemoved(cleanup === "cleared" ? answer : { state: answer, clearBrowser: true });
              await client.auth.signOut({ scope: "local" });
            } else if (answer === "again") {
              setStatus((now) => (typeof now === "object" && now !== null ? { ...now, fresh: false } : now));
            } else return answer;
            return null;
          }}
          onClose={() => setOpen(false)}
          signIn={
            <SignInCard
              client={client}
              heading="h2"
              keepSignedIn={keepSignedIn}
              onKeepSignedInChange={onKeepSignedInChange}
              returnTo={{ kind: "return", path: "/pro?data=delete", locale }}
              account={{ id: userId, email }}
            />
          }
        />
      )}
    </Section>
  );
}

function Section({ children }: { children: ReactNode }) {
  const t = useTranslations("accountData");
  return (
    <SectionPanel>
      <h2 className="text-lg font-medium text-heading">{t("title")}</h2>
      {children}
    </SectionPanel>
  );
}

/* A button that waits for its own answer stays where the keyboard left it, so it is never really disabled. */
const PRESSED = "min-h-control-touch aria-disabled:cursor-not-allowed aria-disabled:opacity-60";

/** The one download, drawn on the page and again inside the dialog. */
function Download({ copy, locale, onStart }: { copy: Copy; locale: Locale; onStart: () => void }) {
  const t = useTranslations("accountData.copy");
  const section = useTranslations("accountData.sections");
  const busy = copy.kind === "busy";
  return (
    <div>
      <Button className={PRESSED} aria-disabled={busy} onClick={busy ? undefined : onStart}>{t("start")}</Button>
      {busy && (
        <div className="mt-3 space-y-2 text-sm text-muted">
          <progress
            className="ol-progress"
            aria-label={t("start")}
            max={EXPORT_SECTIONS.length}
            value={copy.step}
          />
          <p>{t("step", { step: copy.step + 1, total: EXPORT_SECTIONS.length, section: section(EXPORT_SECTIONS[copy.step]) })}</p>
          {copy.rows > 0 && <p>{t("rows", { count: copy.rows })}</p>}
          {copy.until && <p role="status">{t("limited", {
            time: new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(copy.until),
          })}</p>}
        </div>
      )}
      {copy.kind === "refused" && (
        <p role="alert" className="mt-3 text-sm font-medium leading-relaxed text-heading">
          {t(copy.reason)}
        </p>
      )}
      <div role="status" className="text-sm leading-relaxed text-body">
        {copy.kind === "ready" && (
          <p className="mt-3">
            {t.rich("ready", {
              name: copy.name,
              file: (chunks) => (
                <a href={copy.url} download={copy.name} className="focus-ring rounded font-medium text-accent [overflow-wrap:anywhere]">{chunks}</a>
              ),
            })}
          </p>
        )}
      </div>
    </div>
  );
}

/** How much of a long section the page draws. The file always has all of it. */
const SHOWN_ROWS = 200;
const words = (name: string) => name.replaceAll("_", " ");
const cell = (value: unknown) =>
  value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);

/** The file for somebody without a JSON reader. A section can mix rows of several tables, so each gets its own. */
function Tables({ sections }: { sections: AccountCopy }) {
  const t = useTranslations("accountData");
  return (
    <div className="mt-5">
      <h4 className="text-sm font-medium text-heading">{t("tables.title")}</h4>
      <div className="mt-2 divide-y divide-hairline border-y border-hairline">
        {EXPORT_SECTIONS.map((section) => {
          const rows = sections[section];
          const tables = new Map<string, ExportRow[]>();
          for (const row of rows.slice(0, SHOWN_ROWS)) {
            const name = cell(row.table);
            const own = tables.get(name);
            if (own) own.push(row);
            else tables.set(name, [row]);
          }
          return (
            <details key={section}>
              <summary className="focus-ring flex min-h-control-touch cursor-pointer items-center justify-between gap-4 rounded text-sm">
                <span className="font-medium text-heading">{t(`sections.${section}`)}</span>
                <span className="text-muted">{t("tables.rows", { count: rows.length })}</span>
              </summary>
              <div className="space-y-4 pb-5 pt-1">
                {rows.length === 0 && <p className="text-sm text-muted">{t("tables.empty")}</p>}
                {rows.length > SHOWN_ROWS && (
                  <p className="text-sm text-muted">{t("tables.first", { shown: SHOWN_ROWS, count: rows.length })}</p>
                )}
                {[...tables].map(([name, own]) => <RowTable key={name} name={words(name)} rows={own} />)}
              </div>
            </details>
          );
        })}
      </div>
    </div>
  );
}

function RowTable({ name, rows }: { name: string; rows: ExportRow[] }) {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((key) => key !== "table");
  return (
    /* Wide rows scroll in here, so the box has to take the keyboard. */
    <div role="region" aria-label={name} tabIndex={0} className="focus-ring overflow-x-auto rounded-xl border border-hairline">
      <table className="w-full border-collapse whitespace-nowrap text-left text-sm">
        <caption className="px-4 pt-3 text-left font-medium text-heading">{name}</caption>
        <thead>
          <tr className="border-b border-hairline text-muted">
            {columns.map((key) => <th key={key} scope="col" className="px-4 py-2 font-medium">{words(key)}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index} className="border-b border-hairline text-body last:border-b-0">
              {columns.map((key) => <td key={key} className="px-4 py-2 align-top">{cell(row[key])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type Trouble = "hold" | "failed" | "unconfirmed";

/**
 * The last look before an account goes. It names the account in every state,
 * starts on the way out, and has a red button only while the service says that
 * the sign in is fresh enough to be believed.
 */
function RemoveDialog({
  status, address, download, copying, signIn, readStatus, remove, onClose,
}: {
  status: DeletionStatus | "missing" | "unavailable";
  address: string;
  download: ReactNode;
  copying: boolean;
  signIn: ReactNode;
  readStatus: () => Promise<void>;
  /** Answers only with what is left to say here. */
  remove: () => Promise<Trouble | null>;
  onClose: () => void;
}) {
  const t = useTranslations("accountData.remove");
  const portal = useTranslations("proPortal");
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const [checking, setChecking] = useState(true);
  const [removing, setRemoving] = useState(false);
  const [signing, setSigning] = useState(false);
  const [answer, setAnswer] = useState<Trouble | null>(null);

  const check = useCallback(async () => {
    setChecking(true);
    await readStatus();
    setChecking(false);
  }, [readStatus]);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  useEffect(() => void check(), [check]);

  const view = answer === "hold" || answer === "unconfirmed" ? answer
    : checking && !signing ? "checking"
    : typeof status === "string" ? "unreachable"
    : status.fresh ? "ready" : "again";
  const withCard = signing && view === "again";
  const over = view === "hold" || view === "unconfirmed";
  /* Without an answer nobody knows whether a subscription ends, so the list would be short of a line. */
  const told = typeof status === "object" && !withCard && !over;

  /* Each step takes away the button that was pressed, so the focus goes back to the safe one. */
  useEffect(() => {
    (withCard ? card : cancel).current?.focus({ preventScroll: true });
  }, [view, withCard, removing]);

  async function press() {
    setRemoving(true);
    setAnswer(null);
    setAnswer(await remove());
    setRemoving(false);
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      aria-describedby={told ? `${id}-what` : undefined}
      className="elev-2 mx-4 my-auto w-auto max-w-lg overscroll-contain rounded-2xl border border-hairline bg-surface text-body backdrop:overflow-hidden backdrop:overscroll-contain backdrop:bg-black/60 sm:mx-auto"
      onCancel={(event) => { if (removing) event.preventDefault(); }}
      onClose={() => {
        if (signing) clearIntent();
        onClose();
      }}
    >
      <div className="p-6">
        <div>
          <h1 id={`${id}-title`} className="text-lg font-medium text-heading">{t("title")}</h1>
          <p className="mt-1 text-sm text-muted">{portal("account.signedInAs")}</p>
          <p className="text-base font-medium text-heading [overflow-wrap:anywhere]">{address}</p>
        </div>
        {told && (
          <ul id={`${id}-what`} className="mt-4 list-disc space-y-1 pl-5 text-sm leading-relaxed">
            {status.subscription && (
              <li>{t.rich("subscription", { refund: (chunks) => <DocLink href="/terms#refund">{chunks}</DocLink> })}</li>
            )}
            <li>{t("devices")}</li>
            <li>{t("data")}</li>
            <li>{t("local")}</li>
            <li>{t("final")}</li>
          </ul>
        )}
        {view === "ready" && download !== null && (
          <div className="mt-5 rounded-xl border border-hairline bg-raised p-4">
            <p className="mb-3 text-sm font-medium text-heading">{t("copyFirst")}</p>
            {download}
          </div>
        )}
        <div role="status" className="text-sm font-medium leading-relaxed text-heading">
          {(view !== "ready" || answer === "failed") && (
            <p className="mt-5">
              {view === "checking" ? portal("loading")
                : view === "ready" ? t("failed")
                : view === "hold" ? t.rich("hold", { mail, address: AUTHOR_EMAIL })
                : t(view)}
            </p>
          )}
        </div>
        {withCard && <div ref={card} tabIndex={-1} className="mt-5 outline-none">{signIn}</div>}
      </div>
      <div className="sticky bottom-0 flex flex-wrap justify-end gap-3 *:grow sm:*:grow-0 border-t border-hairline bg-surface px-6 py-4">
        <Button ref={cancel} className="min-h-control-touch" disabled={removing} onClick={() => dialog.current?.close()}>
          {t(over ? "close" : "cancel")}
        </Button>
        {view === "unreachable" && (
          <Button className="min-h-control-touch" onClick={() => void check()}>{portal("accountError.retry")}</Button>
        )}
        {view === "again" && !signing && (
          <Button tone="primary" className="min-h-control-touch" onClick={() => setSigning(true)}>{t("signIn")}</Button>
        )}
        {view === "ready" && (
          <Button tone="danger" className={PRESSED} aria-disabled={removing || copying} onClick={removing || copying ? undefined : () => void press()}>
            {removing ? portal("working") : t("start")}
          </Button>
        )}
      </div>
    </dialog>
  );
}
