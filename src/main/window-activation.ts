import type { BrowserWindow } from 'electron';

type ActivatableWindow = Pick<BrowserWindow, 'isDestroyed' | 'isMinimized' | 'restore' | 'isVisible' | 'show' | 'focus'>;

type HideableWindow = ActivatableWindow & Pick<BrowserWindow, 'hide'>;

export function toggleWindow(win: HideableWindow): void {
  if (win.isDestroyed()) return;
  if (win.isVisible() && !win.isMinimized()) win.hide();
  else revealWindow(win);
}

interface ShortcutHost {
  register(key: string, action: () => void): boolean;
  unregister(key: string): void;
}

export function windowShortcut(host: ShortcutHost, action: () => void) {
  let active: string | null = null;
  return (key: string, persist?: () => void) => {
    if (key === active) {
      persist?.();
      return { ok: true, bossKey: active };
    }
    // An invalid accelerator can throw; a valid one reserved by another
    // application returns false. Neither should remove the working shortcut.
    try {
      if (!host.register(key, action)) return { ok: false, bossKey: active };
    } catch {
      return { ok: false, bossKey: active };
    }
    try {
      persist?.();
    } catch (err) {
      host.unregister(key);
      throw err;
    }
    if (active !== null) host.unregister(active);
    active = key;
    return { ok: true, bossKey: active };
  };
}

export function revealWindow(win: ActivatableWindow): void {
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}
