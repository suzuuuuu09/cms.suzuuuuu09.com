import { Moon, Sun } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { IconSwap } from "@/components/ui/icon-swap";
import { applyTheme, readThemePreference, saveThemePreference } from "@/lib/theme";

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

        const rect = event.currentTarget.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const token = ++transitionTokenRef.current;
        document.documentElement.dataset.themeTransition = String(token);
        const clearAttribute = () => {
          if (document.documentElement.dataset.themeTransition === String(token)) {
            delete document.documentElement.dataset.themeTransition;
          }
        };

        let transition: ViewTransition;
        try {
          transition = document.startViewTransition(() => flushSync(apply));
        } catch {
          clearAttribute();
          apply();
          return;
        }
        // Removed only once the snapshots are gone: any earlier and the
        // browser's default crossfade would start on them.
        void transition.finished.catch(() => {}).finally(clearAttribute);
        // The new snapshot is revealed by a circle growing from the button.
        // Rejects when skipped (a second press, a hidden tab); the theme has
        // changed by then, so there is nothing left to do.
        void transition.ready
          .then(() => {
            const radius = Math.hypot(
              Math.max(x, window.innerWidth - x),
              Math.max(y, window.innerHeight - y),
            );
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
