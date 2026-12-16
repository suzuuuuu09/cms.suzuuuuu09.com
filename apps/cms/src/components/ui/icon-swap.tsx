import type { ReactNode } from "react";

interface IconSwapProps {
  /** False shows the first icon, true the second. */
  swapped: boolean;
  /** "rotate" turns between states (theme); "scale" crossfades with a blur (preview). */
  variant?: "rotate" | "scale";
  className?: string;
  children: [ReactNode, ReactNode];
}

/**
 * Two icons crossfading in one box (see .icon-swap in globals.css). Both stay
 * mounted, so toggling again mid-transition retargets instead of restarting.
 */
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
