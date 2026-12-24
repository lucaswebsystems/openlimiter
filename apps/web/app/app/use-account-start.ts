import type { SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { returningToAccount, storedAccountId } from "@/lib/account-storage";
import { proConfigurationReady } from "@/lib/pro";

function subscribe(notify: () => void) {
  window.addEventListener("storage", notify);
  return () => window.removeEventListener("storage", notify);
}

// A provider return must run the auth client even before it has written a session.
export function useAccountStart(client: SupabaseClient | null | undefined, injected = false) {
  const owner = useSyncExternalStore(subscribe, storedAccountId, () => undefined);
  const [requested, setRequested] = useState(false);
  const pending = useRef<((value: SupabaseClient | null) => void) | null>(null);
  const signedOut = !injected && proConfigurationReady && owner === null && !returningToAccount();
  const deferred = owner === undefined || (signedOut && !requested);
  useEffect(() => {
    if (!deferred) setRequested(true);
    if (client !== undefined && pending.current) {
      pending.current(client);
      pending.current = null;
    }
  }, [client, deferred]);
  const request = () => new Promise<SupabaseClient>((resolve, reject) => {
    pending.current = value => value ? resolve(value) : reject(new Error("Account unavailable"));
    setRequested(true);
  });
  return { owner, signedOut, deferred, request };
}
