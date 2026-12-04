"use client";

import React, { createContext, useContext, useEffect, useState, useCallback } from "react";

type Theme = "light" | "dark";

const LIGHT_CSS_VARS: Record<string, string> = {
  "--bg-base": "#F5F2EA",
  "--bg-surface": "#FFFFFF",
  "--bg-sunken": "#ECE8DC",
  "--ink-primary": "#1A1918",
  "--ink-ghost": "rgba(26, 25, 24, 0.45)",
  "--accent-primary": "#A6362F",
  "--accent-cite": "#9A5B00",
  "--accent-hot": "#C2410C",
  "--status-retrieve": "#2D62FF",
  "--status-rerank": "#FF5F57",
  "--status-twohop": "#FEBC2E",
  "--status-cache": "#28C840",
  "--danger": "#7F1C34",
  "--border": "rgba(26, 25, 24, 0.12)",
  "--gray-warm": "#71716A",
  "--background": "var(--bg-base)",
  "--foreground": "var(--ink-primary)",
  "--card": "var(--bg-surface)",
  "--card-foreground": "var(--ink-primary)",
  "--popover": "var(--bg-surface)",
  "--popover-foreground": "var(--ink-primary)",
  "--primary": "var(--accent-primary)",
  "--primary-foreground": "#F5F2EA",
  "--secondary": "var(--bg-sunken)",
  "--secondary-foreground": "var(--ink-primary)",
  "--muted": "var(--bg-sunken)",
  "--muted-foreground": "var(--gray-warm)",
  "--accent": "var(--bg-sunken)",
  "--accent-foreground": "var(--ink-primary)",
  "--destructive": "var(--danger)",
  "--destructive-foreground": "#FFFFFF",
  "--ring": "var(--accent-primary)",
  "--dot-color": "rgba(26, 25, 24, 0.14)",
  "--grid-line-color": "rgba(26, 25, 24, 0.05)",
  "--grid-dot-color": "rgba(26, 25, 24, 0.12)",
};

const DARK_CSS_VARS: Record<string, string> = {
  "--bg-base": "#0D0C0B",
  "--bg-surface": "#171514",
  "--bg-sunken": "#201D1B",
  "--ink-primary": "#EFEAD9",
  "--ink-ghost": "rgba(239, 234, 217, 0.48)",
  "--accent-primary": "#E8765A",
  "--accent-cite": "#E8B04B",
  "--accent-hot": "#FF7A4D",
  "--status-retrieve": "#6E97FF",
  "--status-rerank": "#FF8177",
  "--status-twohop": "#FCC64B",
  "--status-cache": "#5AD46F",
  "--danger": "#F0788C",
  "--border": "rgba(239, 234, 217, 0.14)",
  "--gray-warm": "#A8A69A",
  "--background": "var(--bg-base)",
  "--foreground": "var(--ink-primary)",
  "--card": "var(--bg-surface)",
  "--card-foreground": "var(--ink-primary)",
  "--popover": "var(--bg-surface)",
  "--popover-foreground": "var(--ink-primary)",
  "--primary": "var(--accent-primary)",
  "--primary-foreground": "#0D0C0B",
  "--secondary": "var(--bg-sunken)",
  "--secondary-foreground": "var(--ink-primary)",
  "--muted": "var(--bg-sunken)",
  "--muted-foreground": "var(--gray-warm)",
  "--accent": "var(--bg-sunken)",
  "--accent-foreground": "var(--ink-primary)",
  "--destructive": "var(--danger)",
  "--destructive-foreground": "#0D0C0B",
  "--ring": "var(--accent-primary)",
  "--dot-color": "rgba(239, 234, 217, 0.15)",
  "--grid-line-color": "rgba(239, 234, 217, 0.055)",
  "--grid-dot-color": "rgba(239, 234, 217, 0.14)",
};

function syncRootTheme(nextTheme: Theme) {
  const root = document.documentElement;
  const body = document.body;
  if (nextTheme === "dark") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
  root.style.colorScheme = nextTheme;
  root.dataset.theme = nextTheme;
  if (body) {
    body.dataset.theme = nextTheme;
  }
  // Set CSS custom properties directly on <html> and <body> so Safari/WebKit immediately invalidates and repaints var(--...) consumers
  const vars = nextTheme === "dark" ? DARK_CSS_VARS : LIGHT_CSS_VARS;
  for (const [key, value] of Object.entries(vars)) {
    root.style.setProperty(key, value);
    if (body) {
      body.style.setProperty(key, value);
    }
  }
}

interface ThemeContextType {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (theme: Theme, animate?: boolean) => void;
}

const ThemeContext = createContext<ThemeContextType>({
  theme: "light",
  toggleTheme: () => {},
  setTheme: () => {},
});

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>("light");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    // 1. Determine natural theme from current real local time:
    // 6:00 PM to 6:00 AM is Dark Mode; 6:00 AM to 6:00 PM is Light Mode
    const currentHour = new Date().getHours();
    const isNight = currentHour >= 18 || currentHour < 6;
    const timeBasedTheme: Theme = isNight ? "dark" : "light";

    // 2. Check for manual session override, otherwise align with real local time
    const manual = sessionStorage.getItem("allcited_theme_manual");
    const saved = manual ? (localStorage.getItem("allcited_theme") as Theme | null) : null;
    const initial = saved || timeBasedTheme;

    setThemeState(initial);
    syncRootTheme(initial);
    setMounted(true);
  }, []);

  const applyThemeClasses = useCallback((nextTheme: Theme) => {
    setThemeState(nextTheme);
    sessionStorage.setItem("allcited_theme_manual", "true");
    localStorage.setItem("allcited_theme", nextTheme);
    syncRootTheme(nextTheme);
    // Force Safari/WebKit to synchronously invalidate and repaint CSS variables & backdrop-filter layers
    void document.documentElement.offsetHeight;
    void document.body?.offsetHeight;
  }, []);

  const setTheme = useCallback((nextTheme: Theme) => {
    if (typeof document !== "undefined") {
      const isCurrentlyDark = document.documentElement.classList.contains("dark");
      if (isCurrentlyDark === (nextTheme === "dark")) return;
    }
    applyThemeClasses(nextTheme);
  }, [applyThemeClasses]);

  const toggleTheme = useCallback(() => {
    const isCurrentlyDark = typeof document !== "undefined"
      ? document.documentElement.classList.contains("dark")
      : theme === "dark";
    const nextTheme: Theme = isCurrentlyDark ? "light" : "dark";
    applyThemeClasses(nextTheme);
  }, [applyThemeClasses, theme]);

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme }}>
      {mounted ? children : <div style={{ visibility: "hidden" }}>{children}</div>}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  return useContext(ThemeContext);
}
