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
  // Read after mount: the server cannot know what this device stored.
  const [preference, setPreference] = useState<ThemePreference>("system");

  useEffect(() => {
    setPreference(readThemePreference());
  }, []);

  useEffect(() => {
    applyTheme(preference);
    if (preference !== "system") {
      return;
    }

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const follow = () => applyTheme("system");
    media.addEventListener("change", follow);
    return () => media.removeEventListener("change", follow);
  }, [preference]);

  const Icon = ICON[preference];

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`テーマ：${LABEL[preference]}（押すと${LABEL[NEXT[preference]]}）`}
      title={`テーマ：${LABEL[preference]}`}
      onClick={() => {
        const next = NEXT[preference];
        saveThemePreference(next);
        setPreference(next);
      }}
    >
      <Icon className="h-4 w-4" />
    </Button>
  );
}
