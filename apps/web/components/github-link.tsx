"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState, type ReactNode } from "react";
import { formatStarCount } from "@/lib/github";
import { REPO_URL } from "@/lib/site";

export function GitHubLink({ children, className, onClick }: {
  children?: ReactNode;
  className: string;
  onClick?: () => void;
}) {
  const t = useTranslations("nav");
  const [stars, setStars] = useState<number | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/stars", { signal: controller.signal, credentials: "omit" })
      .then((response) => response.ok ? response.json() : null)
      .then((count: unknown) => {
        if (typeof count === "number" && Number.isSafeInteger(count) && count >= 100) setStars(count);
      })
      .catch(() => { /* The plain link is complete on its own. */ });
    return () => controller.abort();
  }, []);

  return (
    <a
      href={REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={children ? (stars === null ? t("githubAria") : t("githubStarsAria", { count: stars })) : undefined}
      className={className}
      onClick={onClick}
    >
      {children ?? "GitHub"}
      {stars !== null && (children ? <span className="text-sm">{formatStarCount(stars)}</span> : ` · ${formatStarCount(stars)}`)}
    </a>
  );
}
