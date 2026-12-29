// 两个阅读界面（`Reader.tsx` 的 txt 阅读器、`FileViewer.tsx` 的 PDF/EPUB 查看器）
// **共用的那几块壳**。
//
// 为什么单开一个文件：这两个界面是两份实现，而这个仓库在它们之间抓到过三次分叉
// （`NoteCard.tsx` 就是第一次抽出来的成果——抽之前查看器那份「一点就删」，
// 而它的注释还写着「判据和 txt 一样」）。去重扫描这次又报出三处逐字节相同的 JSX，
// 都在这儿了。
//
// ⚠️ **只收「两边判据必须一样」的东西。** 往哪儿贴、贴不下怎么翻上去、
// PDF 那一页是 canvas 所以纸色作用不到——那些两边算法不同，不共用
// （同 `NoteCard.tsx` 顶上那条）。

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as KeyEvent, type ReactNode, type RefObject } from 'react';
import { use浮层焦点 } from './anchor.ts';
import { ICO } from './icons.tsx';
import { TtsEngines } from './TtsEngines.tsx';
import { loadImmersive, saveImmersive, type ImmersiveSettings, type ReadSettings, type ThemeId } from './settings.ts';

/** 控件的原生激活键优先于阅读快捷键，含 EPUB iframe 送来的事件。 */
export function 阅读键交给控件(e: KeyboardEvent): boolean {
  const target = e.target as HTMLElement | null;
  if (target?.isContentEditable || target?.closest?.('input, select, textarea')) return true;
  if (e.key !== ' ' && e.key !== 'Enter') return false;
  return !!target?.closest?.(e.key === 'Enter' ? 'button, summary, [role="button"], a[href]' : 'button, summary, [role="button"]');
}

type Seek = {
  unit: '章' | '页' | '节';
  index: number;
  total: number;
  titleAt: (index: number) => string | undefined;
  go: (index: number) => void;
  toc?: () => void;
  percent?: number;
};

function progressPercent({ unit, total, percent }: Seek, ordinal: number, preview = false) {
  if (!preview && percent !== undefined) return percent;
  return total ? Math.round((unit === '页' ? ordinal : ordinal - 1) * 100 / total) : 0;
}

function LocalTime() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: number;
    const tick = () => {
      window.clearTimeout(timer);
      const date = new Date();
      setNow(date);
      timer = window.setTimeout(tick, 60000 - date.getTime() % 60000);
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);
  return <time>{now.toTimeString().slice(0, 5)}</time>;
}

// 独立于排版设置，避免显隐时触发 EPUB 重排。
const statusKey = 'novel.immersive-status';
function ImmersiveStatus({ seek, toolsOpen }: { seek: Seek; toolsOpen: boolean }) {
  const [shown, setShown] = useState(() => {
    try { return localStorage.getItem(statusKey) !== '0'; } catch { return true; }
  });
  const ordinal = seek.index + (seek.unit === '页' ? 0 : 1);
  const chapter = seek.titleAt(seek.index)?.trim() || '第 ' + ordinal + ' ' + seek.unit;
  return <div className="immersive-status">
    {shown && seek.total > 0 && <>
      <span className="status-chapter" title={chapter}>{chapter}</span>
      <span className="status-percent">{progressPercent(seek, ordinal)}%</span>
      <LocalTime />
    </>}
    {toolsOpen && <button onClick={() => {
      setShown(!shown);
      try { localStorage.setItem(statusKey, shown ? '0' : '1'); } catch { /* 本次阅读仍可切换 */ }
    }}>{shown ? '隐藏进度' : '显示进度'}</button>}
  </div>;
}

function ReadingProgress({ seek, position }: { seek: Seek; position?: string }) {
  // 拖动只更新底栏，不重绘整章或请求中途经过的页。
  const [preview, setPreview] = useState<number | null>(null);
  const { unit, index, total } = seek;
  const min = unit === '页' ? 1 : 0;
  const max = min + Math.max(0, total - 1);
  const target = Math.min(max, Math.max(min, preview ?? index));
  const ordinal = target - min + 1;
  const title = seek.titleAt(target)?.trim();
  const count = `第 ${ordinal} / ${total || '…'} ${unit}`;
  const percent = progressPercent(seek, ordinal, preview !== null);
  const dragging = preview !== null;
  const cancel = () => setPreview(null);
  // 切到别的窗口未必会收到 pointerup。
  useLayoutEffect(() => {
    if (!dragging) return;
    window.addEventListener('blur', cancel);
    return () => window.removeEventListener('blur', cancel);
  }, [dragging]);
  const commit = () => {
    cancel();
    if (preview !== null && target !== index) seek.go(target);
  };
  const info = <>
    {preview !== null && <strong>预览</strong>}
    <span className={preview === null ? 'foot-title' : 'foot-preview'}>{title || '第 ' + ordinal + ' ' + unit}</span>
  </>;
  return <div className="foot-progress">
    <div className="foot-info">
      {seek.toc
        ? <button className="foot-chapter" onClick={seek.toc} title={[title, '打开目录'].filter(Boolean).join(' · ')}
            aria-label={`${count} ${title ?? ''}，打开目录`}>{info}</button>
        : <span className="foot-chapter" title={title}>{info}</span>}
      <span className="foot-at">{count}</span>
      {position && (!dragging || unit === '页') && <span className="pager-n">{position}</span>}
      <span className="foot-pct" title={`按${unit}估算的全书进度`}>{total ? percent + '%' : '…'}</span>
    </div>
    <input className="foot-range" data-preview={dragging} type="range" aria-label={'跳到第几' + unit}
      aria-valuetext={`${count}，${title ?? ''} ${percent}%`}
      min={min} max={max} disabled={total < 2} value={target}
      style={{ '--foot-fill': percent + '%', '--seek-fill': (total > 1 ? (ordinal - 1) * 100 / (total - 1) : 0) + '%' } as CSSProperties}
      onChange={e => setPreview(Number(e.currentTarget.value))}
      onPointerUp={commit} onPointerCancel={cancel} onBlur={cancel}
      onKeyUp={e => {
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) commit();
      }}
      onKeyDown={e => {
        if (e.key === 'Escape' && preview !== null) {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      }}
    />
  </div>;
}

export function ReaderPager({ immersive, toolsOpen, unit, previous, next, position, seek, children }: {
  immersive: boolean;
  toolsOpen: boolean;
  seek: Seek;
  unit: '章' | '页';
  previous: { run: () => void; title: string; disabled?: boolean };
  next: { run: () => void; title: string; disabled?: boolean };
  position?: string;
  children?: ReactNode;
}) {
  return <>
    {immersive && <ImmersiveStatus seek={seek} toolsOpen={toolsOpen} />}
    <div className="reader-foot" role="group" aria-label={unit === '章' ? '章节导航' : '翻页'}>
      <button disabled={previous.disabled} onClick={previous.run} title={previous.title}>
        {ICO.prev}<span>上一{unit}</span>
      </button>
      <div className="reader-position">
        {children}
        <ReadingProgress seek={seek} position={position} />
      </div>
      <button disabled={next.disabled} onClick={next.run} title={next.title}>
        <span>下一{unit}</span>{ICO.next}
      </button>
    </div>
  </>;
}

export function ResumeFromLookup({ disabled, onResume }: { disabled: boolean; onResume: () => void }) {
  return (
    <button
      type="button"
      className="foot-resume"
      disabled={disabled}
      onClick={onResume}
    >
      从这里继续读
    </button>
  );
}

export function NightToggle({ night, setTheme }: {
  night: boolean;
  setTheme: (v: ThemeId) => void;
}) {
  return (
    <button
      onClick={() => setTheme(night ? 'shuzhai-day' : 'shuzhai-night')}
      title={night ? '切到白天' : '切到夜间'}
    >
      {night ? ICO.sun : ICO.moon}<span>{night ? '白天' : '夜间'}</span>
    </button>
  );
}

/**
 * 一键纯净阅读：同时收起左右两条工具轨与底栏，只留正文。
 * 两个阅读界面共用同一个按钮文案与退出入口。
 */
export function ImmersiveToggle({ active, shortcut, onToggle }: {
  active: boolean;
  shortcut: string;
  onToggle: () => void;
}) {
  return (
    <button
      aria-current={active}
      onClick={onToggle}
      title={active ? `退出纯净阅读（${shortcut} / Esc）` : `纯净阅读：点正文中间开关工具（${shortcut}）`}
    >
      {ICO.immersive}<span>纯净</span>
    </button>
  );
}

export function useImmersiveSettings() {
  const [value, setValue] = useState(loadImmersive);
  useLayoutEffect(() => saveImmersive(value), [value]);
  return [value, setValue] as const;
}

export type RailPanel = '工具' | '更多';

// 只收临时工具，不关闭目录、笔记或正在编辑的评价。计时独立于阅读进度的更新。
function useEdgeTools({ active, edge: wakeOnEdge, hideSeconds }: ImmersiveSettings, overlay: boolean, panel: RailPanel | null, setPanel: (panel: null) => void) {
  const [edge, setEdge] = useState(false);
  useLayoutEffect(() => {
    setEdge(false);
    if (!active || (overlay && !panel) || (!wakeOnEdge && !panel)) return;
    let timer: number | undefined;
    let awake = !!panel;
    const postpone = () => {
      if (!awake || !hideSeconds) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (document.activeElement?.matches(
          '.immersive-corner button:focus-visible, .reader-actions button:focus-visible, .reader-more-panel button:focus-visible, .immersive-status button:focus-visible'
        )) return;
        awake = false;
        setEdge(false);
        if (panel) setPanel(null);
      }, hideSeconds * 1000);
    };
    const move = (e: PointerEvent) => {
      if (e.buttons || e.pointerType === 'touch') return;
      if (wakeOnEdge && !awake && Math.min(e.clientX, e.clientY, innerWidth - e.clientX, innerHeight - e.clientY) <= 12) {
        if (!window.getSelection()?.isCollapsed) return;
        awake = true;
        setEdge(true);
      }
      postpone();
    };
    const dismissEdge = (e: Event) => {
      if (panel || (e.target as Element).closest?.('.immersive-corner')) return;
      awake = false;
      setEdge(false);
    };
    postpone();
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener('pointermove', move, { signal });
    window.addEventListener('pointerdown', e => {
      dismissEdge(e);
      window.clearTimeout(timer);
    }, { signal, capture: true });
    window.addEventListener('wheel', dismissEdge, { signal, passive: true });
    for (const event of ['keydown', 'focusout', 'pointerup', 'pointercancel']) {
      window.addEventListener(event, postpone, { signal, capture: true });
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, wakeOnEdge, hideSeconds, overlay, panel, setPanel]);
  return edge;
}

/** 临时工具条复用常规按钮，纯净模式下不参与正文排版。 */
export function ReaderActions({
  immersion, shortcut, onExit, panel, setPanel, overlay, choose, close, moreButton, right, reviewing,
  navigation, children, extra, onEdit,
}: {
  immersion: ImmersiveSettings;
  shortcut: string;
  onExit: () => void;
  panel: RailPanel | null;
  setPanel: (panel: null) => void;
  overlay: boolean;
  choose: (which: RailPanel | '评价') => void;
  close: () => void;
  moreButton: RefObject<HTMLButtonElement | null>;
  right: RefObject<HTMLDivElement | null>;
  reviewing: boolean;
  navigation: ReactNode;
  children: ReactNode;
  extra?: ReactNode;
  onEdit?: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const more = panel === '更多';
  const immersive = immersion.active;
  const visible = immersive && (panel !== null || reviewing);
  const edge = useEdgeTools(immersion, overlay, panel, setPanel);
  use浮层焦点(visible, trigger, bar);
  use浮层焦点(more, moreButton, menu);
  useLayoutEffect(() => {
    if (!panel) return;
    // 只响应读者主动翻动正文。自动滚动、朗读跟随不能抢走正在操作的工具。
    const body = bar.current?.parentElement?.querySelector('.reader-body');
    body?.addEventListener('wheel', close, { passive: true });
    return () => body?.removeEventListener('wheel', close);
  }, [panel, close]);
  return <>
    {immersive && <div className="immersive-corner" data-reveal={visible || edge}>
      <button ref={trigger} className="immersive-tools" aria-expanded={visible}
        aria-label={visible ? '收起阅读工具' : '显示阅读工具'}
        title={visible ? '收起阅读工具' : '显示阅读工具（也可点正文中间）'}
        onClick={() => visible ? close() : choose('工具')}>
        {ICO.tools}
      </button>
      <button className="immersive-exit" aria-label="退出纯净阅读"
        onClick={onExit} title={`退出纯净阅读（${shortcut} / Esc）`}>
        {ICO.immersive}
      </button>
    </div>}
    <div className="reader-actions" ref={bar} data-reveal={visible}
      onClickCapture={e => {
        if (panel && !(e.target as Element).closest('.reader-more')) close();
      }}>
      <nav className="reader-rail" aria-label="阅读导航与显示">{navigation}</nav>
      <div className="reader-tools" role="group" aria-label="本书工具" ref={right}>
        {children}
        <button ref={moreButton} className="reader-more" aria-expanded={more}
          aria-current={more || reviewing} title="更多阅读操作" onClick={() => choose('更多')}>
          {ICO.more}<span>更多</span>
        </button>
      </div>
    </div>
    {more && <div className="reader-pop reader-more-panel" ref={menu} role="group" aria-label="更多阅读操作">
      <button onClick={() => choose('评价')}>{ICO.star}评价</button>
      {onEdit && <button onClick={() => { close(); onEdit(); }}>{ICO.info}编辑</button>}
      {extra && <div className="reader-more-extra" onClick={close}>{extra}</div>}
    </div>}
  </>;
}

/**
 * 朗读引擎弹窗。两个阅读界面原来逐字节相同地各写一份。
 *
 * 结构（`.modal-backdrop` + `.modal`）保持原样不动：焦点那一套由
 * `modal-a11y.ts` 一处管全部弹窗，认的是这两个类名。
 */
export function TtsEnginesModal({ settings, setSettings, onClose }: {
  settings: ReadSettings;
  setSettings: (f: (prev: ReadSettings) => ReadSettings) => void;
  onClose: () => void;
}) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        {/* 对话框标题一律 h2：同族里「书签与划线」是 h2，这里原来是 h3，
            文档大纲跳了一级。`modal-a11y` 认 h1-h3，两个都接得到名字，所以只有大纲受影响 */}
        <h2 style={{ marginTop: 0 }}>朗读引擎</h2>
        <TtsEngines
          read={settings}
          applyRead={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
        />
        <div className="modal-actions">
          <button onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}

export function useTocSearch(bookId: number, open: boolean) {
  const [filter, setFilter] = useState('');
  const [draft, setDraft] = useState('');
  useLayoutEffect(() => {
    setDraft('');
    setFilter('');
  }, [bookId]);
  useLayoutEffect(() => {
    if (!open) setFilter('');
  }, [open]);
  return {
    filter, draft,
    setFilter(value: string) {
      setFilter(value);
      setDraft(value);
    },
  };
}

export function TocLabel({ title, query, number }: { title: string; query: string; number: number }) {
  const at = query ? title.toLowerCase().indexOf(query) : -1;
  const end = at + query.length;
  return (
    <>
      {!title.startsWith(`第${number}章`) && <span className="toc-number">{number}</span>}
      <span className="toc-t">{at < 0 ? title : (
        <>{title.slice(0, at)}<mark>{title.slice(at, end)}</mark>{title.slice(end)}</>
      )}</span>
    </>
  );
}

export function tocKeys(e: KeyEvent<HTMLElement>) {
  if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const target = e.target as HTMLElement;
  const search = target.matches('input[type="search"]');
  if (!search && !target.matches('.toc-item')) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    if (e.repeat) return;
    if (!search) target.click();
    else if ((target as HTMLInputElement).value.trim()) {
      e.currentTarget.querySelector<HTMLButtonElement>('.toc-jump, .toc-item')?.click();
    }
    return;
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  e.stopPropagation();
  const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.toc-item')];
  const active = rows.findIndex(row => row.getAttribute('aria-current') === 'true');
  const at = target instanceof HTMLInputElement
    ? (target.value.trim() ? -1 : active)
    : rows.indexOf(target as HTMLButtonElement);
  const next = at + (e.key === 'ArrowDown' ? 1 : -1);
  if (next < 0) e.currentTarget.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  else rows[next]?.focus();
}

export function TocHead({ bookTitle, filter, draft, setFilter, onClose, children, count, total, position, jump }: {
  bookTitle: string;
  count: number;
  total: number;
  position: string;
  jump?: { unit: '章' | '页'; max: number; go: (n: number) => void; title?: (n: number) => string };
  onClose: () => void;
  children?: ReactNode;
} & ReturnType<typeof useTocSearch>) {
  const input = useRef<HTMLInputElement>(null);
  const query = filter.trim();
  useLayoutEffect(() => {
    const panel = input.current?.closest<HTMLElement>('.toc');
    const rail = panel?.parentElement?.querySelector<HTMLElement>('.reader-rail');
    if (!panel || !rail) return;
    const align = () => {
      const box = rail.getBoundingClientRect();
      const left = box.left - panel.offsetWidth - 12;
      panel.style.left = getComputedStyle(rail).position === 'absolute'
        ? `${left >= 12 ? left : box.right + 12}px` : '';
      panel.querySelector('.toc-item[aria-current="true"]')?.scrollIntoView({ block: 'center' });
    };
    align();
    window.addEventListener('resize', align);
    return () => window.removeEventListener('resize', align);
  }, []);
  useLayoutEffect(() => {
    if (query) input.current?.closest('.toc')?.querySelector('.toc-list')?.scrollTo(0, 0);
  }, [query]);
  const number = /^\d+$/.test(query) ? Number(query) : 0;
  const placeholder = jump?.unit === '章' ? '搜索章名、卷名或输入目录序号'
    : jump ? '搜索标题或输入页码' : '搜索章节标题';
  const locate = () => {
    setFilter('');
    input.current?.focus();
    input.current?.closest('.toc')?.querySelector('.toc-item[aria-current="true"]')?.scrollIntoView({ block: 'center' });
  };
  return (
    <div className="toc-head">
      <div className="toc-title">
        <h3 className="pop-title">目录</h3>
        <span className="toc-book-context" title={bookTitle}>{bookTitle}</span>
        <button className="toc-close" onClick={onClose}>收起</button>
      </div>
      <input
        autoFocus ref={input} type="search" aria-label={placeholder}
        placeholder={placeholder}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="toc-status">
        <span role="status">{query ? `匹配 ${count} / ${total}` : `${position} · 共 ${total} ${jump?.unit === '章' ? '章' : '项'}`}</span>
        <button className="toc-close" onClick={locate}>定位当前</button>
      </div>
      {jump && number > 0 && number <= jump.max && (
        <button className="toc-jump" onClick={() => jump.go(number)}>
          ↵ 跳到{jump.title ? `「${jump.title(number)}」` : `第 ${number} 页`}
        </button>
      )}
      {!filter && draft && (
        <button className="toc-resume" onClick={() => { setFilter(draft); input.current?.focus(); }}>
          继续搜索「{draft}」
        </button>
      )}
      {children}
    </div>
  );
}
