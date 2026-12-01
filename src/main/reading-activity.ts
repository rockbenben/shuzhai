import type { DatabaseSync } from 'node:sqlite';
import { powerMonitor, type BrowserWindow } from 'electron';
import { READING_IDLE_MS, ReadingClock, localDay } from '../core/reading-clock.ts';
import { rememberReadingStatsStart, saveReadingDays } from '../core/reading-statistics.ts';

const SAVE_INTERVAL_MS = 30_000;

export function watchReadingActivity(db: DatabaseSync, win: BrowserWindow) {
  let active: { bookId: number; clock: ReadingClock } | undefined;
  const pending = new Map<string, NonNullable<typeof active>>();
  let suspended = false;
  let locked = false;
  let closed = false;
  let focused = false;
  rememberReadingStatsStart(db, localDay());

  const now = () => ({ elapsed: performance.now(), wall: Date.now() });
  const flush = () => {
    const currentTime = now();
    const sessions = [...pending.values()];
    if (active) sessions.push(active);
    try {
      for (const { bookId, clock } of sessions) {
        if (db.prepare('select 1 from book where id = ? or id = (select book_id from reading_stats_day where session_id = ? limit 1)')
          .get(bookId, clock.sessionId)) {
          saveReadingDays(db, bookId, clock.snapshot(currentTime));
        }
        pending.delete(clock.sessionId);
      }
    } catch (error) {
      console.warn('[reading] 保存阅读时长失败', error);
    }
  };
  const sync = () => {
    if (closed) return;
    const foreground = !suspended && !locked && !win.isDestroyed()
      && win.isVisible() && !win.isMinimized() && win.isFocused();
    if (foreground === focused) return;
    focused = foreground;
    active?.clock.setForeground(foreground, now());
    if (!foreground) flush();
  };
  const blur = () => {
    if (closed || !focused) return;
    focused = false;
    active?.clock.setForeground(false, now());
    flush();
  };
  const finish = () => {
    if (!active) return;
    active.clock.setForeground(false, now());
    pending.set(active.clock.sessionId, active);
    active = undefined;
    flush();
  };
  const suspend = () => { suspended = true; blur(); };
  const resume = () => { suspended = false; sync(); };
  const lock = () => { locked = true; blur(); };
  const unlock = () => { locked = false; sync(); };
  powerMonitor.on('suspend', suspend).on('resume', resume).on('lock-screen', lock).on('unlock-screen', unlock);
  win.on('focus', sync).on('restore', sync).on('show', sync);
  win.on('blur', blur).on('minimize', blur).on('hide', blur);
  win.webContents.on('render-process-gone', finish).on('did-start-navigation', (_event, _url, sameDocument, mainFrame) => {
    if (mainFrame && !sameDocument) finish();
  });
  const timer = setInterval(flush, SAVE_INTERVAL_MS);
  sync();

  return {
    receive(message: unknown) {
      if (closed || !message || typeof message !== 'object') return;
      const { action, sessionId, bookId } = message as { action?: string; sessionId?: string; bookId?: number };
      if (typeof sessionId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(sessionId)) return;
      if (action === 'open' && Number.isSafeInteger(bookId) && bookId! > 0 &&
          db.prepare('select 1 from book where id = ?').get(bookId!)) {
        if (active?.clock.sessionId === sessionId) return;
        finish();
        sync();
        active = { bookId: bookId!, clock: new ReadingClock(sessionId, READING_IDLE_MS) };
        active.clock.setForeground(focused, now());
      } else if (sessionId === active?.clock.sessionId) {
        if (action === 'close') finish();
        if (action === 'activity') active.clock.activity(now());
      }
    },
    close() {
      if (closed) return;
      finish();
      flush();
      closed = true;
      clearInterval(timer);
      powerMonitor.off('suspend', suspend).off('resume', resume).off('lock-screen', lock).off('unlock-screen', unlock);
    },
  };
}
