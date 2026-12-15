import * as React from "react";

import { cn } from "../lib/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  count?: number;
}

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}

/**
 * Compact pill switcher aligned with the desktop console's raised-segment
 * language (muted track, card-surface selected pill with hairline shadow).
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn("inline-flex flex-wrap items-center gap-0.5 rounded-full bg-muted p-0.5", className)}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-card font-medium text-foreground [box-shadow:var(--seg-edge)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span>{option.label}</span>
            {option.count !== undefined && (
              <span className="tabular-nums text-[11px] opacity-75">{option.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
