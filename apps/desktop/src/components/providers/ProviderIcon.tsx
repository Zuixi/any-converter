import type { CSSProperties } from "react";

import { providerIconSource, type ProviderIconLookup } from "../../lib/provider-icons";

/**
 * Provider brand tile matching `AgentIcon`'s lightweight rendering model:
 * multi-color SVGs render via `<img>`, monochrome SVGs render via CSS
 * `mask-image` + `bg-current` so they stay legible in both light and dark mode,
 * and unknown custom relays fall back to a 2-character monogram.
 */
export function ProviderIcon({
  id,
  name,
  baseUrl,
  size = "md",
  className = "",
}: ProviderIconLookup & {
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const icon = providerIconSource({ id, name, baseUrl });
  const tileClass =
    size === "sm"
      ? "grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-muted/80 text-foreground ring-1 ring-inset ring-border/60"
      : size === "lg"
        ? "grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-muted/80 text-foreground ring-1 ring-inset ring-border/60"
        : "grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-muted/80 text-foreground ring-1 ring-inset ring-border/60";
  const glyphClass = size === "sm" ? "h-4 w-4" : size === "lg" ? "h-5 w-5" : "h-4 w-4";

  if (icon.kind === "monogram") {
    return (
      <span
        aria-hidden="true"
        className={`${tileClass} text-[11px] font-semibold uppercase text-muted-foreground ${className}`}
      >
        {icon.text}
      </span>
    );
  }

  if (icon.kind === "image") {
    return (
      <span aria-hidden="true" className={`${tileClass} ${className}`}>
        <img
          alt=""
          src={icon.url}
          draggable={false}
          className={`${glyphClass} object-contain`}
        />
      </span>
    );
  }

  const maskStyle: CSSProperties = {
    WebkitMaskImage: `url(${icon.url})`,
    maskImage: `url(${icon.url})`,
    WebkitMaskSize: "contain",
    maskSize: "contain",
    WebkitMaskRepeat: "no-repeat",
    maskRepeat: "no-repeat",
    WebkitMaskPosition: "center",
    maskPosition: "center",
  };
  return (
    <span aria-hidden="true" className={`${tileClass} ${className}`}>
      <span className={`block bg-current ${glyphClass}`} style={maskStyle} />
    </span>
  );
}
