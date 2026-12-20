import { Moon, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { IconSwap } from "@/components/ui/icon-swap";
import { applyTheme, readThemePreference, saveThemePreference } from "@/lib/theme";

function createViewportOriginProbe(name: string): HTMLDivElement {
  // 1px × 1px so mobile GPUs do not allocate a full-screen texture for a
  // transparent helper. opacity: 0 keeps it rendered (so the browser captures
  // it in the view transition) while painting nothing.
  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.style.position = "fixed";
  probe.style.top = "0";
  probe.style.left = "0";
  probe.style.width = "1px";
  probe.style.height = "1px";
  probe.style.margin = "0";
  probe.style.padding = "0";
  probe.style.border = "0";
  probe.style.opacity = "0";
  probe.style.pointerEvents = "none";
  probe.style.contain = "strict";
  probe.style.viewTransitionName = name;
  document.body.append(probe);
  return probe;
}

function measureRevealGeometry(
  button: HTMLButtonElement,
  fallbackRect: DOMRect,
  probe: HTMLDivElement,
  probeName: string,
) {
  // Re-reading at ready catches a button inside a still-sliding drawer closer
  // to the frame the browser actually snapshotted.
  const rect = button.isConnected ? button.getBoundingClientRect() : fallbackRect;
  const vx = rect.left + rect.width / 2;
  const vy = rect.top + rect.height / 2;

  // ::view-transition-new(root) is laid out in the snapshot containing block
  // (which includes retractable mobile URL bars and CSS zoom), whereas
  // getBoundingClientRect() is in layout-viewport coordinates. The probe's
  // ::view-transition-group gives the exact origin offset and scale between
  // the two spaces (see W3C CSS View Transitions §4.1 and CSSWG #11456).
  const rootGroupStyle = window.getComputedStyle(
    document.documentElement,
    "::view-transition-group(root)",
  );
  const probeGroupStyle = window.getComputedStyle(
    document.documentElement,
    `::view-transition-group(${probeName})`,
  );
  const probeRect = probe.isConnected ? probe.getBoundingClientRect() : null;
  const probeWidth = Number.parseFloat(probeGroupStyle.width);
  const probeHeight = Number.parseFloat(probeGroupStyle.height);

  let x = vx;
  let y = vy;
  if (
    probeRect &&
    probeRect.width > 0 &&
    probeRect.height > 0 &&
    probeWidth > 0 &&
    probeHeight > 0
  ) {
    const scaleX = probeWidth / probeRect.width;
    const scaleY = probeHeight / probeRect.height;
    let offsetX = 0;
    let offsetY = 0;
    const { transform } = probeGroupStyle;
    if (transform && transform !== "none" && typeof DOMMatrix === "function") {
      const matrix = new DOMMatrix(transform);
      offsetX = matrix.e;
      offsetY = matrix.f;
    }
    x = offsetX + (vx - probeRect.left) * scaleX;
    y = offsetY + (vy - probeRect.top) * scaleY;
  }

  const rootWidth = Number.parseFloat(rootGroupStyle.width) || window.innerWidth;
  const rootHeight = Number.parseFloat(rootGroupStyle.height) || window.innerHeight;
  const radius = Math.hypot(Math.max(x, rootWidth - x), Math.max(y, rootHeight - y));
  return { x, y, radius };
}

export function ThemeToggle() {
  // null until read after mount: the server cannot know this device's theme.
  const [dark, setDark] = useState<boolean | null>(null);
  // Marks the one view transition this reveal belongs to, so a superseded
  // transition finishing late cannot strip the attribute from its successor.
  const transitionTokenRef = useRef(0);

  // Follows the device until a choice is stored; a stored choice wins.
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const follow = () => {
      applyTheme(readThemePreference());
      setDark(document.documentElement.classList.contains("dark"));
    };

    follow();
    media.addEventListener("change", follow);
    return () => media.removeEventListener("change", follow);
  }, []);

  const label = dark ? "ライトモードにする" : "ダークモードにする";

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      disabled={dark === null}
      onClick={(event) => {
        const next = dark ? "light" : "dark";
        // One update: the stored choice, the class and the icon swap all land
        // inside the view transition's snapshot (flushSync below).
        const apply = () => {
          saveThemePreference(next);
          applyTheme(next);
          setDark(next === "dark");
        };
        const reveal =
          typeof document.startViewTransition === "function" &&
          !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!reveal) {
          apply();
          return;
        }

        const button = event.currentTarget;
        const fallbackRect = button.getBoundingClientRect();
        const token = ++transitionTokenRef.current;
        const probeName = `theme-toggle-origin-${token}`;
        document.documentElement.dataset.themeTransition = String(token);
        const probe = createViewportOriginProbe(probeName);
        const cleanup = () => {
          probe.remove();
          if (document.documentElement.dataset.themeTransition === String(token)) {
            delete document.documentElement.dataset.themeTransition;
          }
        };

        let transition: ViewTransition;
        try {
          transition = document.startViewTransition(() => flushSync(apply));
        } catch {
          cleanup();
          apply();
          return;
        }
        // Removed only once the snapshots are gone: any earlier and the
        // browser's default crossfade would start on them.
        void transition.finished.catch(() => {}).finally(cleanup);
        // The new snapshot is revealed by a circle growing from the button.
        // Rejects when skipped (a second press, a hidden tab); the theme has
        // changed by then, so there is nothing left to do.
        void transition.ready
          .then(() => {
            const { x, y, radius } = measureRevealGeometry(button, fallbackRect, probe, probeName);
            document.documentElement.animate(
              {
                clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`],
              },
              {
                duration: 450,
                easing: "cubic-bezier(0.77, 0, 0.175, 1)",
                pseudoElement: "::view-transition-new(root)",
              },
            );
          })
          .catch(() => {});
      }}
    >
      <IconSwap swapped={dark === true} variant="rotate" className="h-4 w-4">
        <Moon className="h-4 w-4" />
        <Sun className="h-4 w-4" />
      </IconSwap>
    </Button>
  );
}
