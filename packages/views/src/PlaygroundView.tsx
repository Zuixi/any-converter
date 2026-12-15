import { Card, CardContent, PageHeader } from "@any-converter/ui";
import { ConversionPlayground, useI18n } from "@any-converter/core";

export function PlaygroundView() {
  const { t } = useI18n();

  return (
    <section className="page-container">
      <PageHeader title={t("playground.title")} description={t("playground.subtitle")} />
      <Card>
        <CardContent className="pt-4">
          <ConversionPlayground />
        </CardContent>
      </Card>
    </section>
  );
}
