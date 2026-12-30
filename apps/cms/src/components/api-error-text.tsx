import type { ApiErrorDisplayParts } from "@/lib/api-error-display";

export function ApiErrorText({ parts }: { parts: ApiErrorDisplayParts }) {
  return (
    <>
      {parts.message}
      {parts.nextStep ? ` ${parts.nextStep}` : null}
      {parts.code ? <span className="text-xs text-muted-foreground">（{parts.code}）</span> : null}
    </>
  );
}
