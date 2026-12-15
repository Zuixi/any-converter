import { useState } from "react";
import { errorMessage, useI18n } from "@any-converter/core";
import { AlertBanner, Button } from "@any-converter/ui";

import { api } from "../../lib/api";
import { isDesktopApp } from "../../lib/platform";

/**
 * Actionable banner shown whenever a config mutation requires a gateway
 * restart. Desktop users can restart directly in place instead of navigating
 * back to Dashboard.
 */
export function RestartBanner({
  message,
  onRestarted,
}: {
  message?: string;
  onRestarted?: () => void;
}) {
  const { t } = useI18n();
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string>();
  const canRestart = isDesktopApp();

  const handleRestart = async () => {
    setRestarting(true);
    setError(undefined);
    try {
      await api.restartServer();
      onRestarted?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div className="grid gap-2">
      <AlertBanner
        tone="warn"
        action={
          canRestart ? (
            <Button
              size="sm"
              variant="outline"
              disabled={restarting}
              onClick={() => void handleRestart()}
            >
              {restarting ? t("common.loading") : t("desktop.dashboard.restart")}
            </Button>
          ) : undefined
        }
      >
        {message ?? t("desktop.config.restartRequired")}
      </AlertBanner>
      {error && <AlertBanner tone="error">{error}</AlertBanner>}
    </div>
  );
}
