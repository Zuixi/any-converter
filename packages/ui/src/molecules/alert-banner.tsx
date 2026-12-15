import * as React from "react";

import { cn } from "../lib/utils";

export type AlertTone = "error" | "warn" | "info" | "ok";

const TONE_CLASSES: Record<AlertTone, string> = {
  error: "border-drift/35 bg-drift-soft text-drift",
  warn: "border-warn/35 bg-warn-soft text-warn",
  ok: "border-ok/35 bg-ok-soft text-ok",
  info: "border-border bg-muted/60 text-muted-foreground",
};

export interface AlertBannerProps {
  tone?: AlertTone;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  role?: "alert" | "status";
}

/** Unified inline status/error/warning banner using semantic tokens. */
export function AlertBanner({
  tone = "info",
  action,
  children,
  className,
  role,
}: AlertBannerProps) {
  const effectiveRole = role ?? (tone === "error" ? "alert" : "status");
  return (
    <div
      role={effectiveRole}
      className={cn(
        "flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border px-3.5 py-2.5 text-[13px] leading-snug",
        TONE_CLASSES[tone],
        className,
      )}
    >
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}
