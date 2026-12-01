import { useCallback, useEffect, useRef, type RefObject } from 'react';

export function useReadingActivity(bookId: number, ready: boolean, body: RefObject<HTMLElement | null>) {
  const session = useRef<{ id: string; opened: boolean } | null>(null);
  const lastInput = useRef(-Infinity);
  const lastScroll = useRef(-Infinity);

  useEffect(() => {
    const current = { id: crypto.randomUUID(), opened: false };
    session.current = current;
    lastInput.current = -Infinity;
    lastScroll.current = -Infinity;
    return () => {
      session.current = null;
      if (current.opened) send('close', current.id);
    };
  }, [bookId]);

  useEffect(() => {
    const current = session.current;
    if (!ready || !current || current.opened) return;
    current.opened = true;
    send('open', current.id, bookId);
  }, [bookId, ready]);

  const activity = useCallback(() => {
    const current = session.current;
    if (current?.opened) send('activity', current.id);
  }, []);

  const watchScroll = useCallback((target: HTMLElement | Document) => {
    const input = (e: Event) => {
      if (e.isTrusted) lastInput.current = performance.now();
    };
    const key = (e: Event) => {
      const { key } = e as KeyboardEvent;
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(key) &&
          !(e.target as Element | null)?.closest?.('input, textarea, select, [contenteditable]')) input(e);
    };
    const pointer = (e: Event) => {
      if (!((e as PointerEvent).buttons & 1)) return;
      const el = e.target as HTMLElement | null;
      if (!el?.getBoundingClientRect || el.scrollHeight <= el.clientHeight) return;
      const rect = el.getBoundingClientRect();
      const x = (e as PointerEvent).clientX - rect.left;
      if (x < el.clientLeft || x >= el.clientLeft + el.clientWidth) input(e);
    };
    const scroll = () => {
      const now = performance.now();
      // 程序滚动也发 scroll。只有紧跟阅读手势的实际位移才续时。
      if (now - lastInput.current > 400 || now - lastScroll.current < 400) return;
      lastScroll.current = now;
      activity();
    };
    target.addEventListener('wheel', input, { capture: true, passive: true });
    target.addEventListener('touchmove', input, { capture: true, passive: true });
    target.addEventListener('pointerdown', pointer, true);
    target.addEventListener('pointermove', pointer, true);
    target.addEventListener('keydown', key, true);
    target.addEventListener('scroll', scroll, { capture: true, passive: true });
    return () => {
      target.removeEventListener('wheel', input, true);
      target.removeEventListener('touchmove', input, true);
      target.removeEventListener('pointerdown', pointer, true);
      target.removeEventListener('pointermove', pointer, true);
      target.removeEventListener('keydown', key, true);
      target.removeEventListener('scroll', scroll, true);
    };
  }, [activity]);

  useEffect(() => {
    if (body.current) return watchScroll(body.current);
  }, [body, watchScroll]);
  return { activity, watchScroll };
}

function send(action: 'open' | 'activity' | 'close', sessionId: string, bookId?: number) {
  void window.novel.readingActivity({ action, sessionId, bookId }).catch((e) => console.warn('[reading]', e));
}
