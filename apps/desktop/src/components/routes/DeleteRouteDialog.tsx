import { useI18n } from "@any-converter/core";

import { ConfirmDialog } from "../layout/Dialog";

export function DeleteRouteDialog({
  pattern,
  busy,
  onCancel,
  onConfirm,
}: {
  pattern: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();

  return (
    <ConfirmDialog
      title={t("desktop.routes.deleteTitle").replace("{pattern}", pattern)}
      description={t("desktop.routes.deleteBody")}
      detail={
        <code className="block truncate rounded-lg border bg-muted/30 px-3 py-2 font-mono text-xs">
          {pattern}
        </code>
      }
      cancelLabel={t("desktop.routes.cancel")}
      confirmLabel={busy ? t("desktop.routes.deleting") : t("desktop.routes.deleteConfirm")}
      destructive
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
