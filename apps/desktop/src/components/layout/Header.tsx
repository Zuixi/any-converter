import { PageHeader } from "@any-converter/ui";

export function Header({ title, subtitle }: { title: string; subtitle: string }) {
  return <PageHeader title={title} description={subtitle} />;
}
