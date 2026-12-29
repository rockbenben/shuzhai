import { useEffect, useMemo, useRef } from 'react';
import { 点到哪边 } from '../core/reading-pos.ts';
import { 滚动方式 } from './settings.ts';

type Direction = -1 | 1;
type TapActions = {
  immersive: boolean;
  tapTurn: boolean;
  blocked: boolean;
  paged: boolean;
  tools: boolean;
  overlay: boolean;
  show: (which: '工具' | null) => void;
  turn: (side: Direction) => void;
  scroller: () => HTMLElement | null;
  boundary: (side: Direction) => void;
};

function activate(actions: TapActions, side: ReturnType<typeof 点到哪边>) {
  if (actions.blocked) return;
  if (actions.overlay && !actions.tools) { actions.show(null); return; }
  if (side === 0) {
    if (actions.immersive) actions.show(actions.tools ? null : '工具');
    return;
  }
  if (actions.tools) actions.show(null);
  if (actions.immersive && !actions.tapTurn) return;
  if (actions.paged) { actions.turn(side); return; }
  if (!actions.immersive) return;
  const box = actions.scroller();
  if (box && !scrollScreen(box, side)) actions.boundary(side);
}

/** 同一组事件也接到 EPUB 的文档上。跨 iframe 不能用主窗口的 instanceof Element。 */
export function useReaderTap(actions: TapActions) {
  const latest = useRef(actions);
  latest.current = actions;
  const tap = useMemo(() => {
    let timer: number | undefined;
    let start: { x: number; y: number; selected: boolean } | undefined;
    const cancel = () => window.clearTimeout(timer);
    const down = (e: PointerEvent) => {
      cancel();
      const selection = (e.target as Element).ownerDocument.getSelection();
      start = { x: e.clientX, y: e.clientY, selected: !!selection && !selection.isCollapsed };
    };
    const click = (e: MouseEvent, viewport: HTMLElement) => {
      const from = start;
      start = undefined;
      const target = e.target as Element;
      const doc = target.ownerDocument;
      // mouseup 已经弹出划线卡。紧跟着的 click 不能收卡、翻页或显示工具。
      if (e.defaultPrevented || e.button !== 0 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey
        || !doc.getSelection()?.isCollapsed || target.closest('a, button, input, select, textarea, label, summary, [contenteditable], [role="button"], .card, [data-note-id]')) return;
      if (from && (from.selected || Math.hypot(e.clientX - from.x, e.clientY - from.y) > 5)) return;
      const frame = doc.defaultView?.frameElement;
      const x = e.clientX + (frame?.getBoundingClientRect().left ?? 0) - viewport.getBoundingClientRect().left;
      if (x < 0 || x >= viewport.clientWidth) return;
      const paper = latest.current.immersive && viewport.classList.contains('reader-body')
        ? viewport.querySelector('article')?.getBoundingClientRect() : undefined;
      const width = Math.min(paper?.width ?? viewport.clientWidth, viewport.clientWidth);
      const side = 点到哪边(x - (viewport.clientWidth - width) / 2, width);
      if (!latest.current.immersive) { activate(latest.current, side); return; }
      // 双击选词、三击选段的第二次按下会取消第一次点击。不要阻止浏览器建立选区。
      cancel();
      if (e.detail > 1) return;
      timer = window.setTimeout(() => {
        if (viewport.isConnected && target.isConnected && doc.getSelection()?.isCollapsed) activate(latest.current, side);
      }, 260);
    };
    return { down, click, cancel };
  }, []);
  useEffect(() => {
    const events = ['pointerdown', 'keydown', 'wheel', 'blur'] as const;
    for (const name of events) window.addEventListener(name, tap.cancel, true);
    return () => {
      tap.cancel();
      for (const name of events) window.removeEventListener(name, tap.cancel, true);
    };
  }, [tap, actions.immersive]);
  return tap;
}

/** 下滑模式按视口翻，保留约一成重叠。已在边界时由宿主决定是否换章。 */
function scrollScreen(box: HTMLElement, side: Direction) {
  const limit = box.scrollHeight - box.clientHeight;
  if (side < 0 ? box.scrollTop <= 1 : box.scrollTop >= limit - 1) return false;
  box.scrollBy({ top: side * box.clientHeight * .9, behavior: 滚动方式() });
  return true;
}
