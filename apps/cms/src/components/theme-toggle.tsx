import { Monitor, Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  applyTheme,
  readThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "@/lib/theme";

const NEXT: Record<ThemePreference, ThemePreference> = {
  system: "light",
  light: "dark",
  dark: "system",
};

const LABEL: Record<ThemePreference, string> = {
  system: "端末の設定",
  light: "ライト",
  dark: "ダーク",
};

const ICON = { system: Monitor, light: Sun, dark: Moon };

export function ThemeToggle() {
  // null until read after mount: the server cannot know what this device
  // stored, and applying a guess would undo what the head script already set.
  const [preference, setPreference] = useState<ThemePreference | null>(null);

  useEffect(() => {
    setPreference(readThemePreference());
  }, []);

  useEffect(() => {
    if (preference === null) {
      return;
    }

    applyTheme(preference);
    if (preference !== "system") {
      return;
    }

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const follow = () => applyTheme("system");
    media.addEventListener("change", follow);
    return () => media.removeEventListener("change", follow);
  }, [preference]);

  const shown = preference ?? "system";
  const Icon = ICON[shown];

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`テーマ：${LABEL[shown]}（押すと${LABEL[NEXT[shown]]}）`}
      title={`テーマ：${LABEL[shown]}`}
      // Until the stored choice is read, cycling from a guess would overwrite it.
      disabled={preference === null}
      onClick={() => {
        const next = NEXT[shown];
        saveThemePreference(next);
        setPreference(next);
      }}
    >
      <Icon className="h-4 w-4" />
    </Button>
  );
}
