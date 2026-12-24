"use client";

import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { useTranslations } from "next-intl";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { repairPhonePush } from "@/lib/pro-notifications";

const NotificationSettings = lazy(() => import("./notification-settings").then(m => ({ default: m.NotificationSettings })));

export interface AlertScope {
  provider: string;
  meter: string;
  label: string;
}

function BellGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
      <path d="M10 21h4" />
    </svg>
  );
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function NotificationBell({
  client,
  session,
  onInstall,
  scopes,
  trialOffered = false,
  onStartTrial,
  requested = false,
  onRequested,
}: {
  client: SupabaseClient;
  session: Session;
  onInstall: (returnFocus?: HTMLElement) => void;
  scopes: readonly AlertScope[];
  /** Whether this account has never had a trial, decided by the hub. */
  trialOffered?: boolean;
  onStartTrial?: () => void;
  /** An alert's own link asked for the panel. Answered once, then handed back. */
  requested?: boolean;
  onRequested?: () => void;
}) {
  const t = useTranslations("hub");
  const [revision, setRevision] = useState(0);
  const rotated = useRef(false);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!requested) return;
    setOpen(true);
    onRequested?.();
  }, [requested, onRequested]);

  useEffect(() => {
    if (!open) return undefined;
    const node = panel.current;
    const triggerNode = trigger.current;
    node?.focus();
    const closeOnKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        return;
      }
      if (event.key !== "Tab" || node === null) return;
      const focusable = [...node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === node)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    const closeOnPointer = (event: MouseEvent) => {
      if (wrap.current !== null && !wrap.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", closeOnKey);
    document.addEventListener("mousedown", closeOnPointer);
    return () => {
      document.removeEventListener("keydown", closeOnKey);
      document.removeEventListener("mousedown", closeOnPointer);
      triggerNode?.focus();
    };
  }, [open]);

  useEffect(() => {
    const changed = (event: MessageEvent) => {
      if (event.data?.type !== "pushsubscriptionchange") return;
      rotated.current = true;
      setRevision((n) => n + 1);
    };
    navigator.serviceWorker?.addEventListener("message", changed);
    return () => navigator.serviceWorker?.removeEventListener("message", changed);
  }, []);

  useEffect(() => {
    // Keep an opted in phone registered even if its owner never opens alerts.
    if (open) return;
    const refreshKeys = rotated.current;
    rotated.current = false;
    void repairPhonePush(client, session, refreshKeys).catch(() => {});
  }, [client, session, open, revision]);

  return (
    <div ref={wrap} className="ol-notification-wrap">
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        onPointerDown={() => { void import("./notification-settings"); }}
        onFocus={() => { void import("./notification-settings"); }}
        aria-haspopup="dialog"
        aria-label={t("alerts.open")}
        title={t("alerts.open")}
        onClick={() => setOpen((current) => !current)}
        className="ol-icon-control ol-tap focus-ring"
      >
        <BellGlyph />
      </button>

      {open && (
        <section
          ref={panel}
          className="ol-menu ol-notification-popover"
          role="dialog"
          aria-modal="true"
          aria-label={t("alerts.title")}
          tabIndex={-1}
        >
          <div className="ol-notification-heading">
            <strong>{t("alerts.title")}</strong>
            <button type="button" className="focus-ring" onClick={() => setOpen(false)}>
              {t("providers.close")}
            </button>
          </div>
          <Suspense fallback={<p role="status">{t("alerts.loading")}</p>}>
            <NotificationSettings
              client={client}
              session={session}
              scopes={scopes}
              trialOffered={trialOffered}
              onStartTrial={onStartTrial}
              onClose={() => setOpen(false)}
              onInstall={() => onInstall(trigger.current ?? undefined)}
              revision={revision}
              refreshKeys={rotated}
              retry={() => setRevision(n => n + 1)}
            />
          </Suspense>
        </section>
      )}
    </div>
  );
}
