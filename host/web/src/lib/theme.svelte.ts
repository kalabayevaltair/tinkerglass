import { nextThemeMode, parseThemeMode, resolveTheme, THEME_STORAGE_KEY, type ResolvedTheme, type ThemeMode } from "./theme.ts";

class Theme {
  mode = $state<ThemeMode>("system");
  systemDark = $state(false);

  get resolved(): ResolvedTheme {
    return resolveTheme(this.mode, this.systemDark);
  }

  private readStored(): ThemeMode {
    try {
      return parseThemeMode(localStorage.getItem(THEME_STORAGE_KEY));
    } catch {
      return "system";
    }
  }

  private apply(mode: ThemeMode) {
    if (typeof document === "undefined") return;
    if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
    else delete document.documentElement.dataset.theme;
  }

  set(mode: ThemeMode) {
    this.mode = mode;
    try {
      if (mode === "system") localStorage.removeItem(THEME_STORAGE_KEY);
      else localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      /* private mode */
    }
    this.apply(mode);
  }

  cycle() {
    this.set(nextThemeMode(this.mode));
  }

  start(): () => void {
    if (typeof window === "undefined") return () => {};
    this.mode = this.readStored();
    this.apply(this.mode);
    const mq = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    this.systemDark = !!mq?.matches;
    const onMedia = (event: MediaQueryListEvent) => { this.systemDark = event.matches; };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
      this.mode = this.readStored();
      this.apply(this.mode);
    };
    mq?.addEventListener("change", onMedia);
    window.addEventListener("storage", onStorage);
    return () => {
      mq?.removeEventListener("change", onMedia);
      window.removeEventListener("storage", onStorage);
    };
  }
}

export const theme = new Theme();
