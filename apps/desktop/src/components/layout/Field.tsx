import type React from "react";
import { Label } from "@any-converter/ui";

export function Field({
  label,
  help,
  children,
}: {
  label: string;
  help: string;
  children: React.ReactNode;
}) {
  return (
    <label className="grid gap-1.5">
      <Label>{label}</Label>
      {children}
      {help ? <span className="text-xs leading-relaxed text-muted-foreground">{help}</span> : null}
    </label>
  );
}
