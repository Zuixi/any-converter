import { SessionList, useI18n } from "@any-converter/core";
import { PageHeader } from "@any-converter/ui";

export function LogsView() {
  const { t } = useI18n();

  return (
    <section className="page-container">
      <PageHeader title={t("logs.title")} description={t("logs.subtitle")} />
      <SessionList />
    </section>
  );
}
