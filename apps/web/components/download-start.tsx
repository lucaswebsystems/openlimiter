"use client";

import { useEffect, useRef } from "react";

/**
 * Starts the file download once the next steps are on screen.
 *
 * The page view of /download/started is what counts a download click, so the
 * file starts from here rather than from the button. A file response leaves
 * this page where it is, and the manual link beside the steps covers a browser
 * that blocks it.
 */
export function DownloadStart({ href }: { href: string }) {
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (started.current === href) return;
    started.current = href;
    window.location.assign(href);
  }, [href]);
  return null;
}
