import * as React from "react";

import { cn } from "../lib/utils";

export interface PageHeaderProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}

/**
 * Unified console page header: 18px semibold title, optional quiet 13px
 * subtitle, and a right-aligned action bar.
 */
export function PageHeader({ title, description, actions, className }: PageHeaderProps) {
  return (
    <header className={cn("flex flex-wrap items-start justify-between gap-x-4 gap-y-2", className)}>
      <div className="grid min-w-0 gap-1">
        <h1 className="text-[18px] font-semibold leading-snug tracking-tight text-foreground">{title}</h1>
        {description && <p className="max-w-[76ch] text-[13px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 pt-0.5">{actions}</div>}
    </header>
  );
}
