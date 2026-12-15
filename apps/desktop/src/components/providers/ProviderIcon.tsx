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
  size?: "sm" | "md";
  className?: string;
}) {
  const icon = providerIconSource({ id, name, baseUrl });
  const tileClass =
    size === "sm"
      ? "grid h-6 w-6 shrink-0 place-items-center rounded-md bg-muted text-foreground"
      : "grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-foreground";
  const glyphClass = size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4";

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
