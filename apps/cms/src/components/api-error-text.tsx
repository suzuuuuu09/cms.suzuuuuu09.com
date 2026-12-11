import type { ApiErrorDisplayParts } from "@/lib/api-error-display";

/**
 * Renders one structured API error (ADR-086 Decision 5): the Japanese
 * sentence and next step at reading size, with the machine code kept
 * small at the end for support.
 */
export function ApiErrorText({ parts }: { parts: ApiErrorDisplayParts }) {
  return (
    <>
      {parts.message}
      {parts.nextStep ? ` ${parts.nextStep}` : null}
      {parts.code ? <span className="text-xs text-muted-foreground">（{parts.code}）</span> : null}
    </>
  );
}
