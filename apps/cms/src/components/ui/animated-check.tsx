/** A check that draws itself in (stroke-dashoffset, see globals.css). */
export function AnimatedCheck({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path className="animated-check-path" d="M20 6 9 17l-5-5" />
    </svg>
  );
}
