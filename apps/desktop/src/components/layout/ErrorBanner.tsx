import { AlertBanner } from "@any-converter/ui";

export function ErrorBanner({ message }: { message: string }) {
  return <AlertBanner tone="error">{message}</AlertBanner>;
}
