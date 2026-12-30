import type { ReactNode } from "react";

interface IconSwapProps {
  swapped: boolean;
  variant?: "rotate" | "scale";
  className?: string;
  children: [ReactNode, ReactNode];
}

/** Both stay mounted, so toggling again mid-transition retargets instead of restarting. */
export function IconSwap({ swapped, variant = "scale", className, children }: IconSwapProps) {
  return (
    <span
      aria-hidden="true"
      data-swapped={swapped || undefined}
      data-variant={variant}
      className={`icon-swap ${className ?? ""}`}
    >
      <span className="icon-swap-face">{children[0]}</span>
      <span className="icon-swap-face">{children[1]}</span>
    </span>
  );
}
