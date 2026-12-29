import { useReaderTap } from './reader-tap.ts';
import { ScrollDock, useAutoScroll } from './AutoScroll.tsx';
import type { OriginalLocation } from '../core/open.ts';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ICO } from './icons.tsx';
import { ReviewCard, useReview } from './ReviewCard.tsx';
import { useAnchored, use浮层焦点 } from './anchor.ts';
import { ReadSettingsPanel } from './ReadSettings.tsx';
import { TtsLayer, useSleepTimer } from './TtsLayer.tsx';
import { 底色, 实色, use划线色板 } from './highlight-view.ts';
import { HighlightPickCard, NoteCard, 贴住 } from './NoteCard.tsx';
import type { HighlightColor } from '../core/highlight-data.ts';
/* ⚠️ **引 core 那一份，别手抄。** 这儿原来是个只有两列的 `Bookmark`，
   而 `bookmark.list` 返回的是整行——`dup-decls.mjs` 当场报
   「同一个 rpc 两种返回类型」（查看器那半也要用它，两份必然分叉） */
import type { Bookmark } from '../core/status.ts';
import { anchorIndex, anchorOffset, atEndScrolling, atEndPaging, 超出窗口, 该卸几章, ANCHOR_SLACK_PX } from '../core/reading-pos.ts';
import type { Detail } from './BookEditor.tsx';
import type { FontFile } from './Settings.tsx';
import { rpc } from './rpc.ts';
// 从 core 引：渲染进程原来抄了一份，而且已经掉了 `bookId` 那个字段
import type { ChapterText } from '../core/reader.ts';
// 刷新接口的返回形状只有一份（scan.ts），探测和真刷新两个调用点共用——
// 各写一份内联类型会被 dup-decls 当撞名抓
import type { RefreshFileResult } from '../core/scan.ts';
import {
  applySettings, applyFontFaces, loadSettings, saveSettings, loadKeys, actionFor, keyLabel,
  isNightTheme, type ReadSettings, type Action, 滚动方式 } from './settings.ts';
import { FindInBook, type Hit } from './FindInBook.tsx';
import { useImmersiveSettings, ReaderActions, type RailPanel, ImmersiveToggle, NightToggle, ReaderPager, ResumeFromLookup, TocHead, TocLabel, tocKeys, useTocSearch, TtsEnginesModal, 阅读键交给控件 } from './ReaderChrome.tsx';
import { HighlightsPanel } from './HighlightsPanel.tsx';
import { splitParagraphs, sliceByMarks, speakingParagraph, splitImages, 第n处, type Mark } from '../core/paragraphs.ts';
import { 是机械分段 } from '../core/labels.ts';
import { useTts } from './useTts.ts';
import { useReadingActivity } from './useReadingActivity.ts';
import { 造Range } from './pdf-text.ts';

interface TocEntry {
  idx: number;
  volume: string | null;
  title: string;
}


interface Props {
  bookId: number;
  bookTitle: string;
  startAt: number;
  /** 上次读到这一章的第几个字符。断点续读要精确到段落，不是到章 */
  startOffset?: number;
  /** 从「全库笔记」点一条：打开那本书、落到那一处。不给的话那一档是只读的 */
  location?: OriginalLocation;
  onOpenBook?: (bookId: number, location: OriginalLocation) => void;
  /** 就地盖一层「编辑书信息」弹窗改这本书的资料——**不退出阅读**。阅读位置是
      边读边存的（翻章/滚动都写库），关了弹窗还在这本书的原处。 */
  onEdit?: () => void;
  /** 目录里认出是硬分段时，直接开这本书的章节规则编辑器 */
  onChapters: (title: string) => void;
  /** App 层弹窗（编辑 / 在线地址 / 改名…）压在阅读器上时为 true：键盘全让给弹窗，
      别在背后翻页或退出（Esc 关弹窗由 App 那条 window 监听管） */
  modalOpen?: boolean;
  exitLabel: string;
  onExit: () => void;
}

/**
 * 标题行由 readChapter 一并返回，这里从正文里去掉避免重复显示。
 * **划线的偏移量是相对这个 body 算的**，和主进程 highlight.resolve 用的是同一个口径。
 */
function bodyOf(text: string, title: string): string {
  return text.startsWith(title) ? text.slice(title.length) : text;
}

async function loadChapter(bookId: number, idx: number) {
  const { marks, ...chapter } = await rpc<ChapterText & { marks: Mark[] }>('chapter.read', { bookId, idx, withMarks: true });
  return { chapter, marks };
}

function prepareChapter(chapter: ChapterText) {
  return { ...chapter, renderKey: Symbol(), paras: splitParagraphs(bodyOf(chapter.text, chapter.title)) };
}

type ReaderChapter = ReturnType<typeof prepareChapter>;

const SCROLL_TARGET_INSET_PX = 8;

function scrollTargetTop(box: HTMLElement, target: HTMLElement, lineTop?: number): number {
  // 混排文字的 offsetParent 可能是开启了 content-visibility 的段落。
  const top = (lineTop ?? target.getBoundingClientRect().top) - box.getBoundingClientRect().top - box.clientTop + box.scrollTop;
  return Math.max(0, Math.min(top - SCROLL_TARGET_INSET_PX, box.scrollHeight - box.clientHeight));
}

function topChapter(box: HTMLElement): HTMLElement | null {
  const articles = [...box.querySelectorAll<HTMLElement>('article[data-chapter]')];
  const index = Math.max(0, articles.findLastIndex(art => art.offsetTop - box.offsetTop <= box.scrollTop + ANCHOR_SLACK_PX));
  const current = articles[index];
  const next = articles[index + 1];
  if (!next) return current ?? null;

  // 两章之间还有纸张内边距和章距。最后一段完全离开视口后，锚点应落在下一章标题。
  // 先看块外框，避免每帧强制排版长章末尾尚未显示的段落。
  const edge = box.getBoundingClientRect().top + box.clientTop;
  const block = current.lastElementChild;
  if (block?.classList.contains('reader-block') && block.getBoundingClientRect().top <= edge) {
    const last = block.lastElementChild;
    if (last && last.getBoundingClientRect().bottom <= edge) {
      const heading = next.firstElementChild;
      if (heading && heading.getBoundingClientRect().top < edge + box.clientHeight) return next;
    }
  }
  return current;
}

function visibleOffset(article: HTMLElement, cutoff: number, viewportTop: number): number {
  const blocks = article.querySelectorAll<HTMLElement>('.reader-block');
  // 滚动档只量块的外框。读取屏外子元素的几何信息会迫使 Chromium 排版整章。
  const position = (el: HTMLElement) => el.getBoundingClientRect().top;
  const index = anchorIndex(blocks.length, cutoff, i => position(blocks[i]));
  if (index < 0) return 0;
  const anchors = blocks[index].querySelectorAll<HTMLElement>('[data-offset]');
  const rows = Array.from(anchors, el => {
    const rect = el.getBoundingClientRect();
    // 混排段落的末尾可能还有图，不能按文字片段的底边跳过它。
    const bottom = el.tagName === 'P' ? rect.bottom : el.closest('p')?.getBoundingClientRect().bottom;
    return { offset: Number(el.dataset.offset), pos: rect.top, bottom };
  });
  // 段距也可能恰好在块边界。只取下一块首段的偏移，不强制排版其内容。
  const next = blocks[index + 1]?.firstElementChild as HTMLElement | undefined;
  if (next?.dataset.offset) rows.push({ offset: Number(next.dataset.offset), pos: Infinity, bottom: undefined });
  return anchorOffset(rows, cutoff, viewportTop);
}

function scrollCharacterOffset(box: HTMLElement, article: HTMLElement, inset = 0): number {
  const top = box.getBoundingClientRect().top + box.clientTop;
  return visibleOffset(article, top + inset + ANCHOR_SLACK_PX, top);
}

// 量一列宽加列间隙，避免把滚动容器的 padding 算进每次翻页的位移。
function pageStride(article: HTMLElement): number {
  const gap = Number.parseFloat(getComputedStyle(article).columnGap);
  return article.offsetWidth + (Number.isFinite(gap) ? gap : 64);
}

function positionPage(article: HTMLElement, page: number, stride: number, animate: boolean) {
  // 深处续读可能一次跨过几千列。只给相邻页做过渡，跳转和重排直接落在目标列。
  if (!animate) article.style.transition = 'none';
  article.style.transform = `translateX(-${page * stride}px)`;
  if (!animate) {
    void article.offsetWidth;
    article.style.transition = '';
  }
}

function pageAtTextOffset(article: HTMLElement, target: HTMLElement, offset: number, stride: number): number {
  const within = offset - Number(target.dataset.offset);
  const rect = within > 0 && !target.querySelector('[data-offset]')
    ? 造Range(target, within, 1)?.getClientRects()[0] : undefined;
  const left = rect ? rect.left - article.getBoundingClientRect().left : target.offsetLeft;
  return Math.max(0, Math.floor(left / stride));
}

function pageStartOffset(article: HTMLElement, page: number): number {
  if (page === 0) return 0;
  const stride = pageStride(article);
  const anchors = article.querySelectorAll<HTMLElement>('[data-offset]');
  const previous = anchorIndex(anchors.length, page - 1, i => Math.floor(anchors[i].offsetLeft / stride));
  const first = anchors[previous + 1];
  const target = first && Math.floor(first.offsetLeft / stride) === page ? first : anchors[previous];
  if (!target) return 0;
  const offset = Number(target.dataset.offset);
  if (Math.floor(target.offsetLeft / stride) === page || target.querySelector('[data-offset]')) return offset;
  // 一段铺满几列时，以当前列的首字定位。只查这一段，避免切换时扫描整章的字符。
  let lo = 0;
  let hi = (target.textContent?.length ?? 0) - 1;
  if (hi < 0 || pageAtTextOffset(article, target, offset + hi, stride) < page) return offset;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (pageAtTextOffset(article, target, offset + mid, stride) < page) lo = mid + 1;
    else hi = mid;
  }
  return offset + lo;
}

function settleScrollTarget(
  box: HTMLElement, article: HTMLElement, target: HTMLElement, offset: number,
  onRelease: () => void, onAlign: (position: number) => void, restoreInset?: number,
): () => void {
  const align = () => {
    const within = offset - Number(target.dataset.offset);
    const lineTop = within > 0 ? 造Range(target, within, 1)?.getClientRects()[0]?.top : undefined;
    // 同一行的字形框比行框略低，首行继续按段顶对齐。
    const rect = target.getBoundingClientRect();
    const firstLine = lineTop !== undefined && lineTop - rect.top < parseFloat(getComputedStyle(target).lineHeight);
    const top = restoreInset !== undefined
      ? rect.top - box.getBoundingClientRect().top + box.scrollTop - restoreInset
      : scrollTargetTop(box, target, firstLine ? undefined : lineTop);
    if (Math.abs(box.scrollTop - top) >= 1) box.scrollTop = top;
    onAlign(box.scrollTop);
  };
  const observer = new ResizeObserver(align);
  // 章末首次复位会受当前滚动上限约束。接上下一章只会增加容器的滚动范围，原章尺寸可能不变。
  const appended = new MutationObserver(() => {
    if (box.contains(target)) align();
  });
  if (box.classList.contains('flow-mode')) appended.observe(box, { childList: true });
  const release = () => {
    appended.disconnect();
    observer.disconnect();
    clearTimeout(timeout);
    window.removeEventListener('pointerdown', release, true);
    window.removeEventListener('wheel', release, true);
    window.removeEventListener('keydown', release, true);
    onRelease();
  };
  const timeout = window.setTimeout(release, 600);
  window.addEventListener('pointerdown', release, { capture: true });
  window.addEventListener('wheel', release, { capture: true, passive: true });
  window.addEventListener('keydown', release, { capture: true });
  // 远处的段落用预估高度。进入视口后重新排版，章内目标会移动。
  observer.observe(article);
  align();
  return release;
}

/** 一批铺多少段。够铺满几屏，又不至于卡顿——实测这个量级建节点在 20ms 内 */
const PARA_BATCH = 600;
const FLOW_PREFETCH_PX = 1200;
const PARA_PREFETCH_PX = 800;

// 划线那四种颜色只此一份，见 `highlight-view.ts`


/**
 * 正文里的一张图。
 *
 * **加载不出来要说话。** 直接让浏览器画那个碎图标、或者干脆 `display:none`，
 * 用户看到的都是「这儿本来有东西，现在没了」——而这正是我们要修的那个毛病
 * （原来「HTML 残留」那条规则把 `<img>` 连标签带地址一起删掉）。
 *
 * `referrerPolicy="no-referrer"`：这些地址是别人网站的，**读到第几章不必告诉人家**。
 * `loading="lazy"`：一章几十张图时别一次全发出去。
 */
function BodyImage({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className="muted body-img-fail" title={src}>
        〔这张图没能加载〕
      </span>
    );
  }
  return (
    <img
      className="body-img"
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

// 追加正文、翻页和开关浮层时，已铺出的整块可直接复用。跟读只更新新旧高亮所在块。
const BLOCK_SIZE = 60;
const NO_MARKS: Mark[] = [];
const ParagraphBlock = memo(function ParagraphBlock({ f, from, to, mine, speakingOffset, 色板, 摆笔记 }: {
  f: ReaderChapter; from: number; to: number; mine: Mark[]; speakingOffset: number | null;
  色板: ReturnType<typeof use划线色板>;
  摆笔记: (mark: Mark, chapterIdx: number, el: HTMLElement) => void;
}) {
  return (
    <div className="reader-block" style={{ '--paragraphs': to - from } as CSSProperties}>
      {f.paras.slice(from, to).map((para) => {
        const renderPieces = (target: { text: string; offset: number }) =>
          sliceByMarks(target, mine).map((piece, i) =>
            piece.mark ? (
              <mark
                key={i}
                data-note-id={piece.mark.id}
                title="点一下：看笔记、写笔记、换颜色或删掉"
                onClick={(e) => {
                  if (!window.getSelection()?.isCollapsed) return;
                  e.stopPropagation();
                  摆笔记(piece.mark!, f.idx, e.currentTarget);
                }}
                style={{
                  background: 底色(piece.mark.color, 色板),
                  color: 'inherit',
                  borderBottom: piece.mark.note ? '2px solid var(--accent)' : 'none',
                  cursor: 'pointer',
                }}
              >
                {piece.text}
              </mark>
            ) : (
              <span key={i}>{piece.text}</span>
            ),
          );

        /*
         * 整段只有图走 `.para-img`；图文混在同一段（例如彩蛋章里
         * `彩蛋章 某某<img …>点击图片`）时，用 `splitImages().segments`
         * 把每段纯文字挂上各自的原文 `data-offset`，这样图渲染出来、
         * 划线与笔记偏移也还和原文对齐（铁律 3）。
         *
         * ⚠️ 判据在 `splitImages().imageOnly`，别在这儿退回 `!text.trim()`：
         * 扒站工具会在标签前粘 `U+0002` 这类看不见的控制字符，trim 不掉，
         * 真踩过（判据旁注释记着是哪本书哪一章）。
         */
        if (!mine.length && !para.text.includes('<')) {
          return <p key={para.offset} data-offset={para.offset}
            className={para.offset === speakingOffset ? 'speaking' : undefined}>{para.text}</p>;
        }
        const 图 = splitImages(para.text);
        if (图.imageOnly) {
          return (
            <p key={para.offset} data-offset={para.offset} className="para-img">
              {图.images.map((src, i) => <BodyImage key={i} src={src} />)}
            </p>
          );
        }
        const isSpeaking = para.offset === speakingOffset;
        if (图.images.length > 0) {
          return (
            <p
              key={para.offset}
              data-offset={para.offset}
              className={isSpeaking ? 'speaking' : undefined}
            >
              {图.segments.map((seg, i) =>
                seg.kind === 'img' ? (
                  <span key={i} className="body-img-block">
                    <BodyImage src={seg.src} />
                  </span>
                ) : (
                  <span key={i} data-offset={para.offset + seg.offset}>
                    {renderPieces({ text: seg.text, offset: para.offset + seg.offset })}
                  </span>
                ),
              )}
            </p>
          );
        }
        return (
          <p
            key={para.offset}
            data-offset={para.offset}
            className={isSpeaking ? 'speaking' : undefined}
          >
            {renderPieces(para)}
          </p>
        );
      })}
    </div>
  );
});

// 只在真正写入时测量段落。连续滚动不能无限推迟存档，停下时仍要补存最后的位置。
function progressQueue() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  let pending: (() => void) | undefined;
  const cancel = () => {
    clearTimeout(timer);
    pending = undefined;
  };
  const flush = () => {
    const save = pending;
    cancel();
    save?.();
  };
  const schedule = (save: () => void, delay: number) => {
    const now = performance.now();
    if (!pending) deadline = now + 3000;
    pending = save;
    clearTimeout(timer);
    if (now >= deadline) flush();
    else timer = setTimeout(flush, Math.min(delay, deadline - now));
  };
  return { schedule, flush, cancel };
}

export function Reader({ bookId, bookTitle, startAt, startOffset, location, onOpenBook, onEdit, onChapters, modalOpen = false, exitLabel, onExit: leave }: Props) {
  const 色板 = use划线色板();
  /** 「试着重新对上」跑着没有 / 跑完说了什么。**结果要照实说三个数**，见那个按钮 */
  const [正在对, set正在对] = useState(false);
  const [对完, set对完] = useState<string | null>(null);
  const [查阅中, set查阅中] = useState(!!location);
  const 查阅 = useRef(查阅中);
  const 初次定位 = useRef(location);
  const 定位落点 = useRef<{ idx: number; offset: number; position: number; mode: ReadSettings['mode'] } | null>(null);
  const progress = useMemo(progressQueue, [bookId]);
  const 存进度 = useCallback((chapterIdx: number, charOffset: number, atEnd?: boolean) => {
    if (查阅.current) return;
    return rpc<{ finished: boolean }>('reading.save', { bookId, chapterIdx, charOffset, atEnd })
      .catch((e: Error) => {
        setNotice('阅读进度保存失败：' + e.message);
        return { finished: false };
      });
  }, [bookId]);
  const [settings, setSettings] = useState<ReadSettings>(loadSettings);
  const [toc, setToc] = useState<TocEntry[]>([]);
  /**
   * 目录是不是机械分段（「未识别章节 N」）。**只有这种书才在目录里给修复入口**；
   * 真切出来的书多一行提示只会碍事。判据在 `labels.ts`，两种繁简写法都认。
   */
  const 未识别 = useMemo(() => 是机械分段(toc.map((c) => c.title)), [toc]);
  /**
   * 屏幕上挂着的那几章，**连续、按 idx 升序**。
   *
   * 「按章」和「左右翻」永远只有一章，和以前一模一样；
   * 「无限下滑」滚到底就往后接一章——**接上来不是换一章**，
   * 上面那几章仍然在 DOM 里，所以往回滚也是无缝的。
   */
  const [chapters, setChapters] = useState<ReaderChapter[]>([]);
  const [idx, setIdx] = useState(startAt);
  /** 正在读的那一章：底栏、进度、划线、朗读、书签全跟着它 */
  const chapter = useMemo(() => chapters.find((c) => c.idx === idx) ?? null, [chapters, idx]);
  /** 后面还有没有章可以接上来——哨兵和自动滚都要问它 */
  const tail = chapters[chapters.length - 1];
  const hasNext = !!tail && tail.idx + 1 < tail.total;
  /**
   * 这本书的书签。**要拿来判断「当前这章加过没有」**，所以整本都要，不是只记一个 flag。
   * **别叫 marks**——那个名字这个文件里已经被划线占着了（`core/paragraphs.ts` 的 `Mark`）。
   */
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [convert, setConvert] = useState('off');
  const match = useRef<{ idx: number; offset: number; within: number; heading: boolean; length: number } | null>(null);
  const [finding, setFinding] = useState(false);
  const [showHl, setShowHl] = useState(false);
  /** 设置浮层：排版类的东西设一次就不动，不该常驻在视野里占位置 */
  const [panel, setPanel] = useState(false);
  /** 设置浮层分两页：排版 / 朗读。理由写在那个浮层的注释里 */
  /** 朗读那一组常用选项。**点「朗读」弹的就是它**，见那个按钮上的注释 */
  const [ttsOpen, setTtsOpen] = useState(false);
  /** 引擎管理（导入/手填/试听/删）。它自己带一份 useTts，开之前要把这边停掉 */
  const [管引擎, set管引擎] = useState(false);
  /** 定时关闭。状态在这儿、界面在 `TtsLayer`——判据写在 `useSleepTimer` 上面 */
  const 计时 = useSleepTimer();
  const { 睡到, set睡到, 睡到Ref } = 计时;
  /**
   * **目录跟着当前章节走。**
   *
   * 不做这件事的后果在长书上很难受：这个库里最多的一本 12058 章，读到第 500 章
   * 打开目录，看到的还是第 1 章那一片——**「我在哪」这个最基本的问题，目录答不上来**。
   *
   * **是回调 ref 不是 effect**，这条踩过：跳章跳出当前窗口时（拖进度条从 399
   * 跳到 3000），effect 跑的那一刻当前章那颗按钮**还没挂上**——`tocSlice` 要等
   * 窗口挪过去的**下一次**渲染才含它，而那次渲染没有任何 effect 依赖发生变化，
   * 于是一次都不滚。回调 ref 是「按钮一挂上就调」，同窗口内跳章和窗口挪过来
   * 两种时机都盖得到。目录关着时整个面板不渲染，所以不用再判 `tocOpen`。
   *
   * `block: 'center'` 而不是 `nearest`：当前章落在中间，上下文都看得到，
   * 才知道前后还有多少。**identity 必须稳定**（`useCallback` 空依赖），
   * 否则每渲染一次都解绑重绑，等于每渲染一次滚一次。
   */
  const curTocRef = useCallback((el: HTMLButtonElement | null) => {
    el?.scrollIntoView({ block: 'center' });
  }, []);
  /** 目录往前那一端的哨兵，见下面的 IntersectionObserver */
  const tocBack = useRef<HTMLButtonElement>(null);
  /*
   * 目录**默认收起**。它现在是覆盖阅读区的浮层（见 styles.css 里 `.toc` 那段），
   * 常驻会挡住正文；参考的 legado 也是叫出来才有。
   *
   * 原来是 `window.innerWidth > 900`——那条是「挤占式侧栏」时代的补丁
   * （窄窗口下它只留 18 字一行）。改成浮层之后宽窄都不用分了。
   */
  const [tocOpen, setTocOpen] = useState(false);
  const [工具层, set工具层] = useState<RailPanel | null>(null);
  const [immersion, setImmersion] = useImmersiveSettings();
  const 纯净 = immersion.active;
  /* 目录是钉在正文栏上的抽屉、不贴着按钮开，所以它不走 `useAnchored`——
     但「开了焦点进去、关了还给那个键」这条对它一样成立，单独接一下 */
  const 目录键 = useRef<HTMLButtonElement>(null);
  const 目录层 = useRef<HTMLElement>(null);
  use浮层焦点(tocOpen, 目录键, 目录层);
  const search = useTocSearch(bookId, tocOpen);
  const tocFilter = search.filter.trim().toLowerCase();
  /**
   * 「屏幕上有浮层吗？有就收掉」。**返回值是「收了没有」。**
   *
   * ⚠️ 放 ref 里是有原因的：键盘那条 effect 在这个组件的**前面**，
   * 而 `只开一个` / `有浮层` 在后面几百行——写进那条 effect 的依赖数组
   * 会在**渲染时**读到还没初始化的 const，当场 TDZ 报错。
   * ref 在事件发生时才读，那时候早就赋好了。
   */
  const 收浮层 = useRef<() => boolean>(() => false);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const 分页锚点 = useRef<{ chapter: ReaderChapter; offset: number; page: number | null }>(null);
  const [回跳起点, set回跳起点] = useState<{ bookId: number; idx: number; offset: number; target: string; inset?: number } | null>(null);
  const returnInset = useRef<number | undefined>(undefined);
  useEffect(() => { set回跳起点(null); }, [bookId]);
  /** 划线按章存。**无限下滑时屏幕上不止一章**，一个数组装不下——
   *  而滚过去的那几章上的划线不该凭空消失 */
  const [marks, setMarks] = useState<Record<number, Mark[]>>({});
  const marksRequests = useRef(new Map<number, symbol>());
  /** 进这本书时要恢复到的章内位置。**只用一次**，之后自己翻章都从头看 */
  const restoreTo = useRef<number | 'end' | null>(startOffset ?? null);
  /** 翻页模式下「上一页」翻出了章首：新章要落在**最后一页**。页数得量完才知道，
   *  所以这个意图用 ref 带到下面量页数那个 effect 里去兑现 */
  const toLastPage = useRef(false);
  const [pendingScroll, setPendingScroll] = useState<number | null>(null);
  /**
   * 搜索结果「跳过来」要落到本章第几处。**只用一次**，兑现完就自己清。
   *
   * 为什么不当场算出偏移、走 `restoreTo` 那条现成的路：偏移要在**这一章的段落表**
   * 上数出来（`第n处`），而换章时目标章可能还在加载。
   * 所以先记下计划，等目标章进窗口后再定位。
   */
  useEffect(() => () => { CSS.highlights.delete('reader-match'); }, [finding, bookId]);
  const [落点计划, set落点计划] = useState<{ 章: number; 词: string; 第几: number } | null>(null);
  /**
   * 这一章已经铺出去多少段。
   *
   * **不能一次性全铺。** 解析再准也总有个别章特别大（这个库里 78 章超过 1MB，
   * 最大的一章 215 万字 / 4.6 万段），一次性建四万多个 React 元素和 DOM 节点
   * 实测**卡死 8 秒以上**——不是慢，是整个界面冻住。
   * 先试过 CSS 的 `content-visibility`（让浏览器跳过屏幕外的排版绘制），
   * 8.3s 只降到 7.6s，说明瓶颈根本不在排版，就在「建这么多节点」本身。
   */
  const tailKey = tail?.renderKey;
  const [visibleTail, setVisibleTail] = useState<{ key: symbol | undefined; count: number } | null>(null);
  const shownParas = visibleTail && visibleTail.key === tailKey ? visibleTail.count : PARA_BATCH;
  const setShownParas = useCallback((count: number) => {
    setVisibleTail((prev) => prev && prev.key === tailKey && prev.count >= count ? prev : { key: tailKey, count });
  }, [tailKey]);
  const moreRef = useRef<HTMLDivElement>(null);

  // 念完一章要不要接着念下一章——只有阅读器知道有没有下一章，所以由它来判
  const chapterRef = useRef<ChapterText | null>(null);
  chapterRef.current = chapter;
  const idxRef = useRef(idx);
  idxRef.current = idx;

  const onChapterEnd = useCallback((continuous: boolean) => {
    // 「这一章念完就停」：**不往下翻**，并且把定时收掉（它已经生效过了）
    if (睡到Ref.current === 'chapter') { set睡到(null); return false; }
    if (!continuous) return false;
    const c = chapterRef.current;
    if (!c || idxRef.current >= c.total - 1) return false;
    // 翻过去就行——念新的这一章由「章变了」那条 effect 接手
    setIdx(idxRef.current + 1);
    return true;
  }, []);

  const tts = useTts(settings, onChapterEnd);


  const ttsStop = tts.stop;
  useEffect(() => {
    if (typeof 睡到 !== 'number') return;
    const t = setTimeout(() => { ttsStop(); set睡到(null); }, Math.max(0, 睡到 - Date.now()));
    return () => clearTimeout(t);
  }, [睡到, ttsStop]);

  /*
   * **换了一章，朗读就跟着换到这一章。**
   *
   * 用户的原话：「朗读不是什么继续，而是自动定位到本章进行读」。
   * 原来这条 effect 只认「朗读自己翻的章」（`autoNext` 计数器），
   * 手动翻章**队列一个字都不动**。当场量到的两种坏法：
   *
   * | 换章之前 | 换章之后 |
   * |---|---|
   * | 正念着第 44 章 | 屏幕到了第 43 章，**嘴里还在念第 44 章** |
   * | 暂停在第 45 章 | 主键还写着「继续」，一点就接着念第 45 章 |
   *
   * 现在两种都归到「章变了」这一件事上：
   *   - **正念着** → 念新的这一章（朗读自动翻章也走这条，`autoNext` 因此删掉了）；
   *   - **暂停着** → 把队列扔掉，主键回到「从这里开始念」——按下去念的是**眼前这一章**。
   *
   * ⚠️ **`tts.speaking` 这个判据不能省**（这条是上一版留下的，仍然成立）：
   * 没有它的话，停掉朗读之后随手拖一下进度条，应用会自己开口念起来，
   * 在线引擎还会把这一章发给第三方服务器。
   * `speakOne` 在「队列空了且 `onChapterEnd()` 返回 true」时是直接 return 的、
   * 不置 `speaking = false`，所以朗读自动翻章那条路上它一直是 true。
   */
  useEffect(() => {
    if (!chapter) return;
    if (tts.speaking) tts.speak(chapter.text);
    else if (tts.paused) tts.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapter?.idx]);
  /** `chapterIdx` 不能省：无限下滑时选中的那段可能在下面**还没读到**的那一章里，
   *  按 `idx` 记会把划线记到上一章去 */
  const [pending, setPending] = useState<
    { chapterIdx: number; offset: number; length: number; text: string;
      /** 这张卡该开在哪儿（相对 `.reader-main`）。判据同下面那个 `贴着` */
      at: { top: number; 锚顶: number; left: number } } | null
  >(null);
  const [noteWriting, setNoteWriting] = useState(false);
  /**
   * 正在查看的那条带笔记的划线，**连同它该开在哪儿**。
   *
   * 原来这张卡是 `position: sticky; top: 0`，钉在正文栏**顶端**——
   * 一条写在某一段上的笔记，弹在半屏之外的地方。更糟的是它在文档流里：
   * 弹出来会把正文整体往下推，**你点的是屏幕下方的一处划线，正在读的那一段却动了**。
   *
   * 笔记是写在这句话旁边的批注，就该出现在这句话旁边。
   * `at` 是相对 `.reader-main` 的坐标，点的时候算一次。
   */
  const [openMark, setOpenMark] = useState<
    { mark: Mark; chapterIdx: number; at: { top: number; 锚顶: number; left: number } } | null
  >(null);
  const mainRef = useRef<HTMLDivElement>(null);
  /**
   * 读完这本书时问一句要不要写评价。
   *
   * **读完那一刻是唯一有话想说的时候。** 原来 `reading.save` 返回的 `finished`
   * 被直接扔掉了——书悄悄标成「已读完」，然后什么都没发生。而这个应用的目标
   * 正是「别再重复翻开一本烂尾的书」，那句话只有此刻写得出来；等回到书架，
   * 想写的人得自己找到那本书、悬停、点「评价」。
   *
   * 三条不打扰的规矩：已经评过的不问、一本书一次会话只问一次、随手能关掉。
   */
  const { reviewing, setReviewing, askReview, openReview, closeReview } = useReview(bookId);

  const 右轨 = useRef<HTMLDivElement>(null);
  const 设置键 = useRef<HTMLButtonElement>(null);
  const 朗读键 = useRef<HTMLButtonElement>(null);
  const 更多键 = useRef<HTMLButtonElement>(null);
  const 设置层 = useRef<HTMLDivElement>(null);
  /** 书内搜索那一层：它不贴着键开（`useAnchored` 管不到它），焦点要单独接 */
  const 搜索键 = useRef<HTMLButtonElement>(null);
  const 搜索层 = useRef<HTMLDivElement>(null);
  const 朗读层 = useRef<HTMLDivElement>(null);
  const 评价层 = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLElement>(null);
  const [error, setError] = useState<string | null>(null);
  /*
   * **和 `error` 不是一回事，所以不共用。** 那一格渲染时写死了「读取失败：」前缀
   * （它服务的是读正文失败那三条路），而这里要说的是「这个动作没做，原因是…」——
   * 塞进去就成了一句假话。同本文件那条「拦下来的理由要说的是真正那一样」。
   */
  const [notice, setNotice] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const { activity: readingActivity } = useReadingActivity(bookId, !查阅中 && chapter?.bookId === bookId, bodyRef);

  /**
   * **追更覆盖写**：文件在外部被换过、库里还是旧章节时，章顶挂一条
   * 「刷新读取」。打开书时只做一次 `stat` 比对（`checkOnly`，不读正文）；
   * 真刷新走左轨的「刷新」或这条上的按钮。
   */
  const [待刷新, set待刷新] = useState(false);
  const [刷新中, set刷新中] = useState(false);
  const [刷新消息, set刷新消息] = useState<string | null>(null);

  useLayoutEffect(() => {
    applySettings(settings);
    saveSettings(settings);
  }, [settings]);

  /**
   * 用户自己装的字体要挂 `@font-face` 才生效。**挂在阅读器这里而不是设置弹窗里**：
   * 原来只在设置挂载时注入，于是「装好字体 → 关掉设置 → 重开应用 → 直接读书」
   * 这条最正常的路上字体是不生效的，而且下拉里还选得到，看起来像装坏了。
   */
  useEffect(() => {
    void rpc<FontFile[]>('font.list')
      .then(applyFontFaces)
      .catch(() => {}); // 字体挂不上不该让书打不开
  }, []);

  /*
   * ⚠️ **下面三条都要 `alive` 守卫。**
   *
   * 换书时**这个组件不会卸载**——`打开别的书` 里那两句 `setReading(null)` 和
   * `setReading({...})` 在同一批里，React 从头到尾只渲染了一次
   * 「旧书 → 新书」，卸载和重挂压根没发生。于是旧书那三个请求还在飞，
   * 回来时会把**新书**的目录、繁简模式、书签盖掉。
   *
   * 后果不是「界面旧了一秒」：书签那条最重——新书里同一章号本来没有书签，
   * 而屏幕上那条是旧书的，于是按 B 的时候它去**删旧书那条书签**
   * （书签的 id 是全库连号的，删得掉）。
   *
   * 同下面 `book.refreshFile` 那条：它写了守卫，这三条原来没写。
   */
  // 先让当前章上屏，避免万章目录的全量查询和 IPC 复制排在正文之前。
  // 正文读取失败时仍能打开目录跳到其他章。
  const canLoadToc = chapters[0]?.bookId === bookId || tocOpen || showHl || !!error;
  useEffect(() => {
    if (!canLoadToc) { setToc([]); return; }
    let alive = true;
    rpc<TocEntry[]>('book.chapters', { bookId })
      .then((t) => { if (alive) setToc(t); })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [bookId, canLoadToc]);

  // 打开书时 stat 一下：文件比库里新（追更覆盖写）就挂刷新条。
  // 失败静默——PDF/EPUB 或文件没了都不该影响读书。
  useEffect(() => {
    let alive = true;
    set待刷新(false);
    void rpc<RefreshFileResult>('book.refreshFile', { bookId, checkOnly: true })
      .then((r) => { if (alive) set待刷新(r.changed); })
      .catch(() => {});
    return () => { alive = false; };
  }, [bookId]);

  useEffect(() => {
    let alive = true;
    void rpc<string>('convert.get', { bookId }).then((c) => { if (alive) setConvert(c); });
    return () => { alive = false; };
  }, [bookId]);

  // 进书时把这本书的书签取回来——右轨那个图标要靠它判断「这一章加过没有」
  useEffect(() => {
    let alive = true;
    void rpc<Bookmark[]>('bookmark.list', { bookId })
      .then((b) => { if (alive) setBookmarks(b); })
      .catch(() => { if (alive) setBookmarks([]); });
    return () => { alive = false; };
  }, [bookId]);

  // 离开阅读器时把朗读停掉——不然退回书架它还在念
  useEffect(() => () => window.speechSynthesis?.cancel(), []);

  // 阅读会话（spec §5.2）：进来开一次、离开结束一次，供「最近在读」用
  useEffect(() => {
    if (查阅中) return;
    let sid: number | null = null;
    let closed = false;
    void rpc<{ id: number }>('session.start', { bookId }).then((s) => {
      if (closed) {
        void rpc('session.end', { id: s.id });
      } else {
        sid = s.id;
      }
    });
    return () => {
      closed = true;
      if (sid !== null) void rpc('session.end', { id: sid });
    };
  }, [bookId, 查阅中]);

  useEffect(() => {
    // **已经铺在屏幕上的那一章不重取。** 无限下滑滚进下一章时 `idx` 会跟着变，
    // 走到这里重取一遍的话 `pendingScroll` 会把容器拉回顶部——
    // 那等于把「无缝往下读」这件事本身取消掉。
    //
    // ⚠️ 依赖里**故意没有 `chapters`**：它一变这个 effect 就重跑，而这个 effect
    // 自己在改它。要的是「idx 变的那一次渲染里，窗口是什么样」，闭包给的正是它。
    if (chapters.some((c) => c.idx === idx)) return;

    let alive = true;
    loadChapter(bookId, idx)
      .then(({ chapter: c, marks }) => {
        if (!alive) return;
        const prepared = prepareChapter(c);
        setChapters([prepared]);
        marksRequests.current.clear();
        setMarks({ [idx]: marks });
        setError(null);
        setNotice(null);
        // 只有「刚进这本书」才回到上次读到的位置；之后自己翻章一律从头看。
        // 用完就清掉，否则翻回这一章又会跳到那个位置。
        //
        // **`?? 0` 不能省，而且这句话原来是空头支票**：`.reader-body` 是同一个
        // 被 React 复用的滚动容器，换章不重置 `scrollTop`。传 null 进去下面那个
        // effect 开头就 return，于是「滚到章尾按 →」是在新章的同一个像素深度上
        // 打开的——正文从中间开始，而且紧接着被滚动监听当成真实进度写进
        // `char_offset`（铁律 3 的数据）。翻页模式也靠这一下把页码归位。
        const last = prepared.paras.at(-1);
        let at = restoreTo.current === 'end'
          ? (last ? last.offset + Math.max(0, last.text.length - 1) : 0) : restoreTo.current;
        const 原文位置 = 初次定位.current;
        初次定位.current = undefined;
        if (原文位置?.kind === 'search') {
          const { offset, text } = 原文位置.anchor;
          if (c.text.startsWith(text, offset)) {
            const 标题长度 = c.text.startsWith(c.title) ? c.title.length : 0;
            at = Math.max(0, offset - 标题长度);
          } else {
            setNotice('搜索结果与当前正文不一致。请重建这本书的正文索引。');
          }
        }
        restoreTo.current = null;
        setPendingScroll(at ?? 0);
        // 翻到哪就记到哪——断点续读靠这条。章内位置由下面的滚动监听补
        progress.cancel();
        void 存进度(idx, at ?? 0);
      })
      .catch((e: Error) => alive && setError(e.message));
    return () => { alive = false; };
  }, [bookId, idx]);

  /** 正在读的那一章的段落。下面跟读高亮、恢复位置、划线全是按它算的 */
  const paragraphs = useMemo(() => chapter?.paras ?? [], [chapter]);

  /**
   * **跟读高亮**：正在念的那一段标出来，滚出视野就带回来。
   *
   * `useTts` 的 `at` 一直算得好好的，注释就写着「用来做跟读高亮」——
   * 而在补上下面这段之前，渲染进程**一次都没读过它**。这是这个仓库最常见的一类缺陷
   * （状态算好了、界面上没人读），前面已经抓到过 `fellBack`、`finished`、
   * `bookmark.list`、建索引的 `onProgress`，这是第五个。没有它，朗读一开口用户就
   * 不知道念到哪了，手一滚更是彻底失去位置——而每个成熟阅读器都跟读高亮。
   *
   * **坐标系要换算**：`tts.speak()` 喂的是整章原文（含标题，所以标题也会被念到），
   * 而段落的 `data-offset` 是相对**去掉标题的正文**算的。差的就是被 `bodyOf`
   * 摘掉的那一截，不减掉的话高亮会整体偏后一段。
   */
  const speakingOffset = useMemo(
    () => (tts.at && chapter
      ? speakingParagraph(paragraphs, tts.at.from, chapter.text, chapter.title)
      : null),
    [tts.at, chapter, paragraphs],
  );

  useEffect(() => {
    if (!tts.follow || !tts.at || !chapter || speakingOffset === null
      || chapter.text.slice(tts.at.from, tts.at.to) !== tts.at.text) return;
    const box = bodyRef.current;
    if (!box) return;
    // 长章是分批铺的，念过了当前这批就先补一批，否则那个 <p> 根本不存在
    const i = paragraphs.findIndex((p) => p.offset === speakingOffset);
    if (chapter === tail && i >= shownParas) {
      const timer = setTimeout(() => setShownParas(shownParas + PARA_BATCH), 0);
      return () => clearTimeout(timer);
    }
    const art = textRef.current;
    const el = art?.querySelector<HTMLElement>(`p[data-offset="${speakingOffset}"]`);
    if (!el || !art) return;
    // 长段会切成多段朗读，同一个段落也可能跨列。
    const offset = tts.at.from - (chapter.text.startsWith(chapter.title) ? chapter.title.length : 0);
    if (settings.mode === 'page') {
      setPage(pageAtTextOffset(art, el, offset, pageStride(art)));
      return;
    }
    const r = 造Range(el, Math.max(0, offset - speakingOffset), tts.at.text.length)?.getBoundingClientRect()
      ?? el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const panel = 朗读层.current?.getBoundingClientRect();
    const bottom = panel && panel.left < r.right && panel.right > r.left ? Math.min(panel.top, b.bottom) : b.bottom;
    if (r.top < b.top + 8 || r.bottom > bottom - 8) {
      const space = Math.max(0, bottom - b.top - r.height);
      box.scrollBy({ top: r.top - b.top - Math.max(8, space / 2), behavior: 滚动方式() });
    }
  }, [tts.follow, tts.at, speakingOffset, shownParas, paragraphs, settings.mode, chapter, tail, setShownParas]);

  /**
   * 滚到底就多铺一批。哨兵进视口即触发，和书架的无限滚动同一套。
   *
   * 翻页模式下 IntersectionObserver 不可靠（内容是被 transform 横向移走的，
   * 哨兵可能一直"在视口里"或一直不在），所以那边改看页码：翻到倒数第二页就续。
   */
  /** 窗口里最后那一章有多少段——哨兵盯的是它，不是「正在读的那一章」 */
  const tailParas = tail?.paras.length ?? 0;

  /**
   * 无限下滑：把下一章接到窗口末尾。
   *
   * **`appending` 那个闸不能省**：IntersectionObserver 在一次滚动里会连着触发好几次，
   * 不挡的话一口气发出去十几个 `chapter.read`，接回来的顺序还不保证。
   */
  /**
   * 窗口满了要从**视野上方很远的地方**卸掉几章，不是停下来不接了。
   *
   * 真实库量的：每章中位数 **6378 字节**，21px / 每行 53 字下大约 **3 屏**。
   * 所以「最多挂 N 章」就是「读到第 N 章之后再也接不下去」——屏幕上还挂着
   * 「下一章…」而它永远不会来。那是个死胡同，不是省事。
   *
   * 判据在 `core/reading-pos.ts`（只卸离开视野够远的整章、**正在读那一章不许卸**、
   * 怎么卸都留一章），这里只负责量几何。
   */
  const 窗口该卸几章 = (box: HTMLElement, want: number) => 该卸几章(
    [...box.querySelectorAll<HTMLElement>('article[data-chapter]')].map((a) => ({
      idx: Number(a.dataset.chapter),
      top: a.offsetTop - box.offsetTop,
      height: a.offsetHeight,
    })),
    box.scrollTop,
    want,
    idxRef.current,
  );

  /**
   * 卸完之后把正文放回原处。
   *
   * **记的是「顶上那一章 + 离视野顶多远」，不是「卸掉了多少像素」。**
   * 后者第一版就写错了：一次滚动里连着卸两回，两笔高度对不上，
   * 正文当场往回蹿了半屏（走查报的是「卸前 第10章/深27 → 卸后 第9章/深607」）。
   * 按锚点写是**幂等**的——多应用一次也还是同一个位置。
   *
   * ⚠️ **必须在 `useLayoutEffect` 里做，不能用 `requestAnimationFrame`**：
   * 窗口不在前台时 Chromium 不产帧，rAF 压根不跑（和 IO、scroll 哑掉同一个原因），
   * 那时候正文会当场蹿掉一段，而且**只在后台窗口里蹿**，是最难查的那种。
   */
  const anchorRef = useRef<{ idx: number; delta: number } | null>(null);
  useLayoutEffect(() => {
    const a = anchorRef.current;
    if (!a) return;
    anchorRef.current = null;
    const box = bodyRef.current;
    const el = box?.querySelector<HTMLElement>(`article[data-chapter="${a.idx}"]`);
    if (box && el) box.scrollTop = el.offsetTop - box.offsetTop + a.delta;
  }, [chapters]);

  /** 顶上露出来的那一章 + 已经读进去多深。卸章前记下它，卸完照着放回去 */
  const 当前锚点 = (box: HTMLElement) => {
    const arts = [...box.querySelectorAll<HTMLElement>('article[data-chapter]')];
    const top = box.scrollTop + ANCHOR_SLACK_PX;
    const a = arts.findLast((x) => x.offsetTop - box.offsetTop <= top) ?? arts[0];
    return a ? { idx: Number(a.dataset.chapter), delta: box.scrollTop - (a.offsetTop - box.offsetTop) } : null;
  };

  const [failedTail, setFailedTail] = useState<symbol | null>(null);
  const flowFailed = failedTail === tailKey;
  const flowReady = settings.mode === 'flow' && !!chapter && chapter.bookId === bookId;
  const contextRef = useRef<{ bookId: number; tail: ReaderChapter | undefined } | null>(null);
  const appending = useRef<typeof contextRef.current>(null);
  useLayoutEffect(() => {
    const context = flowReady ? { bookId, tail } : null;
    contextRef.current = context;
    return () => {
      contextRef.current = null;
      if (appending.current === context) appending.current = null;
    };
  }, [bookId, flowReady, tail]);

  const appendNext = useCallback(async (retry = false) => {
    const context = contextRef.current;
    if (!context || context.tail !== tail || appending.current === context) return;
    // 上一章完整铺好才接新章，否则换了章尾会一次性建出上一章的剩余段落。
    if (!tail || !hasNext || shownParas < tailParas || (flowFailed && !retry)) return;
    appending.current = context;
    if (retry) setFailedTail(null);
    try {
      const { chapter: c, marks } = await loadChapter(context.bookId, tail.idx + 1);
      if (contextRef.current !== context) return;
      const prepared = prepareChapter(c);
      const box = bodyRef.current;
      const want = 超出窗口([...chapters.map(c => c.paras.length), Math.min(PARA_BATCH, prepared.paras.length)]);
      const drop = box && want ? 窗口该卸几章(box, want) : 0;
      if (drop > 0 && box) anchorRef.current = 当前锚点(box);
      setChapters((cs) => (cs[cs.length - 1] === tail ? [...cs.slice(drop), prepared] : cs));
      const first = chapters[drop]?.idx ?? c.idx;
      for (const ci of marksRequests.current.keys()) {
        if (ci < first || ci === c.idx) marksRequests.current.delete(ci);
      }
      setMarks(previous => {
        const next = { ...previous, [c.idx]: marks };
        for (const ci of Object.keys(next)) if (Number(ci) < first) delete next[Number(ci)];
        return next;
      });
    } catch {
      if (contextRef.current === context) {
        setFailedTail(tail.renderKey);
        appending.current = null;
      }
    }
  }, [chapters, flowFailed, hasNext, shownParas, tail, tailParas]);

  /**
   * 无限下滑接下一章有**两条**触发路径，缺一条都读不下去：
   *
   * 1. **快滚到底了** —— 在下面那个滚动监听里，正常读下去走的就是这条；
   * 2. **正文铺完或正文盒变化时已靠近底部**（这个 effect）。短章的容器可能根本没得滚，
   *    一个 scroll 事件都不会有，只靠第 1 条的话短章节会**卡死在「下一章…」上**。
   *    真实书库里这种章节成片地有（章节体检报的「1489 章不到 200 字节」就是它们）。
   *
   * ⚠️ **不能只挂 `IntersectionObserver`**（第一版就是）：它要浏览器在产帧，
   * 而窗口不在前台时 Chromium 会把这件事整个停掉——实测挂一个同样 root、
   * 同样 rootMargin 的对照观察器，1.5 秒里**触发 0 次**。
   * 那条路在真机上好使、在走查里永远不响，等于这个功能没有守卫。
   *
   * 窗口上限 是个安全绳而不是策略：真按到它，说明这本书被切碎成了
   * 几十个填不满一屏的片段，那是章节规则的毛病，该去「章节怎么切」里修，
   * 不该由阅读器一路把整本书拉进 DOM。
   */
  useEffect(() => {
    if (!flowReady || pendingScroll !== null) return;
    const box = bodyRef.current;
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight < FLOW_PREFETCH_PX) void appendNext();
  }, [flowReady, pendingScroll, appendNext]);

  useEffect(() => {
    if (settings.mode === 'page' || shownParas >= tailParas) return;
    const el = moreRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (es) => { if (es[0]?.isIntersecting) setShownParas(shownParas + PARA_BATCH); },
      { root: bodyRef.current, rootMargin: PARA_PREFETCH_PX + 'px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [shownParas, tailParas, settings.mode, setShownParas]);

  useEffect(() => {
    if (settings.mode !== 'page') return;
    if (shownParas < paragraphs.length && page >= pages - 2) setShownParas(shownParas + PARA_BATCH);
  }, [page, pages, shownParas, paragraphs.length, settings.mode, setShownParas]);

  /**
   * 恢复到上次读到的段落。
   *
   * **进度只精确到章是不够的**：这个库里最长的「一章」有 2596 万字节
   * （那本书章节没切开，整本算一章），回到章首等于进度全丢。
   * 段落上带着 `data-offset`，直接按它定位。
   */
  const releaseScrollTarget = useRef<(() => void) | null>(null);
  useEffect(() => () => releaseScrollTarget.current?.(), [bookId, idx, settings.mode]);

  useEffect(() => {
    if (pendingScroll === null || !chapter) return;
    const box = bodyRef.current;
    if (!box) return;
    const art = textRef.current;
    releaseScrollTarget.current?.();
    // **0 = 回到章首，不是「回到第一段」。** 第一段上面还有 `<h2>` 章节标题
    // （70px），按段落定位会把它顶出视野——**翻开一章看不见自己在读第几章**，
    // 而正文区是唯一写着章节名的地方（底栏只有序号、目录还未必开着）。
    // 实测：新开一本书 scrollTop 停在 605，正文从第 6 段开始。
    const hit = match.current?.idx === chapter.idx ? match.current : null;
    const mark = (el?: HTMLElement | null) => {
      if (!hit || !el) return;
      match.current = null;
      const range = 造Range(el, hit.within, hit.length);
      if (range && finding) CSS.highlights.set('reader-match', new Highlight(range));
    };
    if (pendingScroll === 0 && (!hit || hit.heading) && returnInset.current === undefined) {
      mark(art?.querySelector('h2'));
      定位落点.current = null;
      if (settings.mode === 'page') setPage(0);
      else box.scrollTo({ top: art && chapter !== chapters[0] ? art.offsetTop - box.offsetTop : 0 });
      setPendingScroll(null);
      return;
    }
    const targetIndex = Math.max(0, anchorIndex(paragraphs.length, pendingScroll, i => paragraphs[i].offset));
    if (chapter === tail && targetIndex >= shownParas) {
      // 深处续读一次建出上万段会阻塞输入。每批之间让出主线程，换章时撤销旧批次。
      const timer = setTimeout(() => setShownParas(shownParas + PARA_BATCH), 0);
      return () => clearTimeout(timer);
    }
    // 划线的 offset 是「段起点 + 段内字符数」，不是段落对齐的——选中的句子只要
    // 不是从段首开始，精确匹配（下面这行原来的写法）必然落空，退化到「第一个
    // offset ≥ 它」的段落就是跳到下一段去了，正好落在划线句子后面。
    // 改成找「最后一个 offset ≤ 它」的段落：精确命中时就是它自己，命中不了时落回
    // 划线所在的那一段（章节重切对不上时宁可落前一段也别跳过正文）
    // **只在这一章里面找。** 无限下滑时屏幕上不止一章，而 `data-offset` 是
    // **章内**偏移——不圈住范围的话，几章的偏移混在一起，`findLast` 会挑到
    // 后面某一章里一个数值碰巧更大的段落，正文当场跳到别处去
    const offset = paragraphs[targetIndex]?.offset;
    const para = offset === undefined ? null : art?.querySelector<HTMLElement>(`p[data-offset="${offset}"]`);
    const target = para && ([...para.querySelectorAll<HTMLElement>('[data-offset]')]
      .findLast((el) => Number(el.dataset.offset) <= pendingScroll) ?? para);

    mark(target);
    if (settings.mode === 'page') {
      // 翻页模式是 CSS 多列，「位置」是第几列。offsetLeft 除以列宽就是页码
      const targetPage = target && art ? pageAtTextOffset(art, target, pendingScroll, pageStride(art)) : 0;
      定位落点.current = { idx: chapter.idx, offset: pendingScroll, position: targetPage, mode: settings.mode };
      // 保留进入分页前的准确段落，未翻页便切回或退出时不能用同页其他段落覆盖。
      分页锚点.current = { chapter, offset: pendingScroll, page: targetPage };
      setPage(targetPage);
    } else if (target && art) {
      releaseScrollTarget.current = settleScrollTarget(box, art, target, pendingScroll, () => {
        releaseScrollTarget.current = null;
      }, (position) => {
        定位落点.current = { idx: chapter.idx, offset: pendingScroll, position, mode: settings.mode };
      }, returnInset.current);
      // 复位产生的 scroll 事件不应把精确位置改成视口上方露出一角的上一段。
      progress.cancel();
      void 存进度(chapter.idx, pendingScroll);
    } else {
      box.scrollTo({ top: 0 });
    }
    returnInset.current = undefined;
    setPendingScroll(null);
  }, [pendingScroll, chapter, chapters, settings.mode, tail, paragraphs, shownParas, setShownParas, bookId, finding]);

  /**
   * 等待目标章的段落表，数出搜索命中。与续读、划线跳转共用位置恢复。
   */
  useEffect(() => {
    if (!落点计划) return;
    const 节 = chapters.find((f) => f.idx === 落点计划.章);
    if (!节) return;
    set落点计划(null);
    const 落 = 第n处(节.title ?? '', 节.paras, 落点计划.词, 落点计划.第几);
    if (落 === null) return; // 数不到就留在章首——猜一处比留在原地更难被发现
    match.current = { ...落, idx: 节.idx, length: 落点计划.词.length };
    setPendingScroll(落.heading ? 0 : 落.offset + 落.within);
  }, [落点计划, chapters]);

  /**
   * 记住章内位置。**节流到停下来才存**——滚动事件每帧都来，
   * 每帧写一次库在 8000 本的库上是实打实的负担。
   *
   * 顺带判「读到最后一章的最底下」= 读完了。只看章号不行：
   * 从目录跳到最后一章看一眼就被判读完，那本书会从「在读」里消失。
   */
  /**
   * 「正文到没到」——**只这个布尔值进依赖，`chapter` 本身不进**。
   *
   * `chapter` 是按 `idx` 从窗口里找出来的对象，滚过一章就是一个新的，
   * 拿它当依赖等于每认一次章重建一次监听。而监听要不要挂，
   * 从来只取决于「盒子里有没有正文」。
   */
  const 有没有正文 = chapter != null;

  // 退出时仍需读取视口几何，必须在正文卸载之前执行。
  useLayoutEffect(() => {
    const hidden = () => { if (document.hidden) progress.flush(); };
    window.addEventListener('pagehide', progress.flush);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', progress.flush);
      document.removeEventListener('visibilitychange', hidden);
      progress.flush();
    };
  }, [progress]);

  const onExit = useCallback(() => {
    progress.flush();
    leave();
  }, [progress, leave]);

  useEffect(() => {
    const box = bodyRef.current;
    if (!box || !有没有正文 || settings.mode === 'page') return;

    const onScroll = () => {
      // **接下一章不等那 700ms 的节流**：那个节流是给写库用的，
      // 而这一下要赶在用户真滚到底之前，不然章节交界处会顿一下
      appendRef.current(box.scrollHeight - box.scrollTop - box.clientHeight);
      /*
       * **「读到哪一章了」也当场认，不等那 700ms。**
       *
       * `idx` 不只是进度：底栏、目录高亮，还有**卸章的判据**（`该卸几章` 里
       * 「正在读那一章不许卸」）都靠它。让它滞后一整段，一路快滚时窗口就会
       * 把「正在读的那一章」卸掉——`chapter` 当场变 null，而写进度那个监听
       * 效果开头挡着 `!chapter`，**监听整个不下来**：从此进度不再记、下一章
       * 再也不接，底栏成了「第 1 / … 章」。滚了 11691 像素而库里纹丝不动，
       * 屏幕上看着还好好的一直在出字（这一条是走查复现出来的）。
       *
       * ⚠️ **这一句不能留在节流里。** 卸章那条「正在读那一章不许卸」认的就是
       * `idx`：它滞后一整段，保护错了对象，实测窗口一路涨到 19 章、
       * 窗口上限 那条安全绳当场失效。也别把 `idx` 写回下面那个 effect
       * 的依赖——那等于每认一次章重建一次监听，理由在 `有没有正文` 上面。
       */
      const art = topChapter(box);
      if (art) {
        const ci = Number(art.dataset.chapter);
        if (ci !== idxRef.current) { idxRef.current = ci; setIdx(ci); }
      }
      if (releaseScrollTarget.current || 查阅.current) return;
      progress.schedule(() => {
        // 阅读器已经关掉了：那个盒子脱离了文档，量出来全是 0，别拿它写库
        if (!box.isConnected) return;
        // 「顶上是哪一段」和「到底了吗」两条判据都在 `core/reading-pos.ts`，
        // 和翻页模式共用同一份——这两件事以前在两个 effect 里各写了一遍
        const a = topChapter(box);
        if (!a) return;
        const ci = Number(a.dataset.chapter);
        const offset = scrollCharacterOffset(box, a);
        const atEnd = !moreRef.current && atEndScrolling(box.scrollTop, box.clientHeight, box.scrollHeight);
        void 存进度(ci, offset, atEnd)?.then((r) => r.finished && askReview());
      }, 700);
    };

    box.addEventListener('scroll', onScroll, { passive: true });
    // 清理里**不动那个定时器**：重建监听不该把还没落地的写库抹掉（理由见上）
    return () => { box.removeEventListener('scroll', onScroll); };
    // ⚠️ **依赖里既没有 `idx` 也没有 `chapter`**：认章改成当场做之后，这两个
    // 每滚过一章就变一次，写进依赖等于每章重建一次监听。走 ref，同下面 `appendRef`。
  }, [bookId, 有没有正文, settings.mode, progress, askReview]);

  /**
   * ⚠️ **接下一章走 ref，不走依赖。**
   *
   * 第一版把 `appendNext` 和 `chapters` 写进了上面那个 effect 的依赖，于是
   * **每接一章就把滚动监听重建一次**——而那底下压着 700ms 还没落地的进度，
   * 一次重建就抹掉一次。症状是一路滚下去底栏一直写「第 1 章」、
   * 库里的 `chapter_idx` 纹丝不动，**看起来像章号认不出来，其实是根本没写成**。
   * 而那是铁律 3 的数据。
   */
  // 长章分批和跨章都需要滚动兜底。窗口恢复后，哨兵可能没有新的相交事件。
  const appendRef = useRef<(gap: number) => void>(() => {});
  useLayoutEffect(() => {
    appendRef.current = gap => {
      if (shownParas < tailParas) {
        if (gap < PARA_PREFETCH_PX) setShownParas(shownParas + PARA_BATCH);
      } else if (settings.mode === 'flow' && gap < FLOW_PREFETCH_PX) void appendNext();
    };
  }, [appendNext, settings.mode, shownParas, tailParas, setShownParas]);

  /**
   * 翻页模式的进度记录。
   *
   * 上面那个监听 scroll 的 effect 在翻页模式下直接 return——翻页靠 transform 位移，
   * 根本不触发 scroll 事件。**结果是翻页模式下章内位置从来不存、
   * 「读完」也永远不会自动标**，两个功能在这个模式下等于不存在。
   */
  useEffect(() => {
    const box = bodyRef.current;
    if (!box || !chapter || settings.mode !== 'page' || 查阅.current || pendingScroll !== null) return;
    progress.schedule(() => {
      const textEl = textRef.current;
      if (!textEl || Number(textEl.dataset.chapter) !== idx) return;
      const anchor = 分页锚点.current;
      const reflow = anchor?.chapter === chapter && anchor.page === page ? anchor : null;
      const offset = reflow?.offset ?? pageStartOffset(textEl, page);
      // ⚠️ **这个 effect 在刚打开章节时也会跑一次**（page = 0）——
      // `atEndPaging` 里那条 `page > 0` 就是为它设的，理由写在那个函数上面，
      // `reading-pos.test.ts` 钉着
      void 存进度(idx, offset, !reflow && atEndPaging(page, pages))?.then((r) => r.finished && askReview());
    }, 400);
  }, [bookId, idx, page, pages, chapter, settings.mode, pendingScroll, progress]);

  /** 把某一章滚进视野（无限下滑时它可能已经铺在屏幕上了） */
  const scrollToChapter = useCallback((n: number) => {
    const box = bodyRef.current;
    const el = box?.querySelector<HTMLElement>(`article[data-chapter="${n}"]`);
    if (box && el) box.scrollTo({ top: el.offsetTop - box.offsetTop });
  }, []);

  const go = useCallback(
    (to: number, offset?: number) => {
      // 连按方向键时，目标章可能仍在读取。此时仍要守住全书首尾。
      const total = chapter?.total ?? chapters[0]?.total ?? toc.length;
      if (to < 0 || to >= total) return;
      分页锚点.current = null;
      // 无限下滑：要去的那一章已经铺好了，滚过去就是了。
      // 重新取一遍会把窗口砍成一章，下面已经铺好的全丢掉
      if (chapters.some((c) => c.idx === to)) {
        if (offset === undefined) scrollToChapter(to);
        else setPendingScroll(offset);
      } else {
        restoreTo.current = offset ?? null;
      }
      setIdx(to);
    },
    [chapter, chapters, toc.length, scrollToChapter],
  );

  const 记下跳转起点 = (to: number, targetOffset?: number) => {
    const box = bodyRef.current;
    if (!box || !chapter || to < 0 || to >= chapter.total) return;
    // 当场读视口，滚动进度写库还有 700ms 的节流。
    const 分页 = settings.mode === 'page';
    const article = 分页 ? textRef.current : topChapter(box);
    if (!article) return;
    const from = Number(article.dataset.chapter);
    if (from === to && targetOffset !== undefined) {
      const target = article.querySelector<HTMLElement>(`[data-offset="${targetOffset}"]`);
      if (targetOffset === 0) {
        const top = chapters[0]?.idx === from ? 0 : article.offsetTop - box.offsetTop;
        if (分页 ? page === 0 : Math.abs(box.scrollTop - top) < 2) return;
      } else if (target && (分页
        ? Math.floor(target.offsetLeft / pageStride(article)) === page
        : Math.abs(box.scrollTop - scrollTargetTop(box, target)) < 2)) return;
    }
    // 跳转会在目标段上方留白，再跳时仍应记住这一段。
    // 标题还露着一截时，首段尚未抵达视口上沿。用首段量出留白，避免返回时吸到章首。
    const offset = 分页 ? pageStartOffset(article, page) : scrollCharacterOffset(box, article, SCROLL_TARGET_INSET_PX);
    if (from === to && offset === targetOffset && (分页 || offset !== 0)) return;
    const title = chapters.find((c) => c.idx === from)?.title.trim() || `第 ${from + 1} 章`;
    // 标题的存档偏移保持 0，首段仅用于测量返回时的留白。
    const anchor = article.querySelector<HTMLElement>(offset === 0 ? 'p[data-offset]' : `[data-offset="${offset}"]`);
    const inset = !分页 && anchor ? anchor.getBoundingClientRect().top - box.getBoundingClientRect().top : undefined;
    const line = anchor?.textContent?.trim();
    const snippet = line && line.length > 32 ? `${line.slice(0, 32)}…` : line;
    const target = snippet ? `返回「${title}」\n${snippet}` : `返回「${title}」`;
    set回跳起点({ bookId, idx: from, offset, target, inset });
  };

  // 复位时段顶有留白，直接用滚动保存的阈值重算会选中上一段。
  const 原位偏移 = (chapterIdx: number, position: number) => {
    const 落点 = 定位落点.current;
    return 落点?.idx === chapterIdx && 落点.mode === settings.mode && Math.abs(落点.position - position) < 2
      ? 落点.offset : undefined;
  };

  const 从这里继续读 = () => {
    const box = bodyRef.current;
    const 分页 = settings.mode === 'page';
    const article = 分页 ? textRef.current : box && topChapter(box);
    if (!box || !article || pendingScroll !== null) return;
    const chapterIdx = Number(article.dataset.chapter);
    const offset = 原位偏移(chapterIdx, 分页 ? page : box.scrollTop)
      ?? (分页 ? pageStartOffset(article, page) : scrollCharacterOffset(box, article, SCROLL_TARGET_INSET_PX));
    progress.cancel();
    查阅.current = false;
    set查阅中(false);
    void 存进度(chapterIdx, offset);
  };

  const 返回跳转前 = () => {
    if (回跳起点?.bookId !== bookId) return;
    set回跳起点(null);
    setFinding(false);
    setShowHl(false);
    match.current = null;
    set落点计划(null);
    bodyRef.current?.focus({ preventScroll: true });
    returnInset.current = 回跳起点.inset;
    go(回跳起点.idx, 回跳起点.offset);
  };

  const 手动跳章 = (to: number, offset?: number) => {
    if (chapter && to >= 0 && to < chapter.total && (to !== idx || offset === 0)) readingActivity();
    go(to, offset);
  };

  /**
   * 重新从磁盘读这本书（追更覆盖写之后）。后端和扫描走同一份 `parseAndStore`：
   * 重切章、按标题恢复进度、已读完遇新章自动退回在读。
   *
   * 刷新前停在旧最后一章 → 直接跳到**第一个新章**（旧章数就是它的序号）；
   * 否则原地重读当前章。已铺的章文是按旧偏移读的，全部作废——
   * 取章那条 effect 见 chapters 里没有目标章会自己去取。
   * ⚠️ 不能用 `go()` 跳：它的越界判断拿的是**旧的** `chapter.total`，
   * 第一个新章正好被判成「不存在」而直接 return。
   */
  const 刷新 = useCallback(async () => {
    set刷新中(true);
    set刷新消息(null);
    try {
      const r = await rpc<RefreshFileResult>('book.refreshFile', { bookId });
      if (!r.changed) {
        set刷新消息('文件没有变化');
      } else {
        set待刷新(false);
        setToc(await rpc<TocEntry[]>('book.chapters', { bookId }));
        const cur = idxRef.current;
        // 旧章数 = 第一个新章的序号；停在旧最后一章（或更后）才跳
        const newCount = r.from !== null && r.to !== null && r.to > r.from ? r.to - r.from : 0;
        const target = newCount > 0 && cur >= r.from! - 1 ? r.from! : cur;
        set回跳起点(null);
        setChapters([]);
        marksRequests.current.clear();
        setMarks({});
        setIdx(target);
        set刷新消息(newCount > 0 ? `已刷新：多了 ${newCount} 章` : '已刷新');
      }
    } catch (e) {
      set刷新消息((e as Error).message);
    } finally {
      set刷新中(false);
      window.setTimeout(() => set刷新消息(null), 5000);
    }
  }, [bookId, setToc]);

  // 快捷键（spec §6，绑定可自定义）。输入框里打字时不拦截，
  // 否则在目录搜索框里按空格会触发自动滚动
  useEffect(() => {
    const keys = loadKeys();
    const onKey = (e: KeyboardEvent) => {
      /*
       * **App 层弹窗（编辑/在线地址/改名…）压在上面时，键盘一个键都不接。**
       * 不然按 Esc 会一边关弹窗、一边把阅读器退掉（这条监听和 App 那条都收到
       * Esc），按方向键/空格会在弹窗背后翻页、自动滚。Esc 关弹窗交给 App 那条
       * window 监听；这条 effect 没有依赖数组、每次渲染重挂，闭包里的 modalOpen 是新的。
       */
      if (modalOpen || e.defaultPrevented || e.isComposing) return;
      /*
       * **Esc 关掉最上面那一层浮层；一层都没有的时候才是「退出阅读器」。**
       *
       * ⚠️ 原来这儿只特判了**评价卡片和目录**两处，别的浮层——设置、朗读、
       * 书内搜索、书签划线、划过那一段的卡片——开着的时候按 Esc 会一路落到
       * `actionFor` 的 `exit`，**直接退回书架**。实测：开着设置按一下 Esc，
       * `.reader` 就没了。而上面那段注释当时已经写着「Esc 先关最上面那一层」——
       * **注释是对的，代码没做到**，于是它自己成了一条假判据。
       *
       * 收哪些、怎么收，全交给 `只开一个`（它知道关评价要走 `closeReview`：
       * 那句短评是用户打的字，直接扔掉就是丢数据）。
       *
       * 放在下面那个「输入框里不拦」之前是有意的：**正在输入框里打字
       * 恰恰是最可能按 Esc 的时刻**（目录带搜索框、评价卡是个文本域），
       * 被那句 return 挡掉的话 Esc 什么都不做。
       * 只认 `Escape` 本身，不走 `actionFor`——退出键可以改绑成普通字母，
       * 那时候在短评框里打那个字母不该把卡片关掉。
       */
      const 收起或退出 = () => {
        e.preventDefault();
        if (收浮层.current()) return;
        if (纯净) 切纯净();
        else onExit();
      };
      if (e.key === 'Escape') {
        if (!e.repeat) 收起或退出();
        return;
      }
      if (阅读键交给控件(e)) return;

      switch (actionFor(keys, e)) {
        case 'prev': e.preventDefault(); turn(-1); break;
        case 'next': e.preventDefault(); turn(1); break;
        case 'exit': 收起或退出(); break;
        case 'toc': 切换('目录'); break;
        case 'search': e.preventDefault(); 切换('搜索'); break;
        case 'bookmark': void toggleBookmark(); break;
        case 'autoScroll': e.preventDefault(); if (!e.repeat) toggleScroll(); break;
        case 'immersive': e.preventDefault(); 切纯净(); break;
        default: break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  /** 加书签。快捷键和按钮共用这一处 */
  /**
   * 把笔记摆到这条划线**底下**。
   *
   * ⚠️ **挂在 `.reader-main` 上，不在 `.reader-body` 里面。**
   * 翻页模式下 `.reader-body` 带着 `clip-path`，会连着裁掉所有后代——
   * 书内搜索当年就栽在这上面（本文件那条）。所以坐标算成相对 `.reader-main` 的，
   * 卡片也渲染在那一层。
   *
   * ⚠️ 代价是它**不跟着滚**（`.reader-main` 不是滚动容器）。所以正文一滚就把它收掉，
   * 见下面那个 effect——**一张停在原地的批注比没有更糟**：它会指着另一句话。
   */
  const 贴着 = useCallback((R: DOMRect) => {
    const main = mainRef.current;
    if (!main) return null;
    const M = main.getBoundingClientRect();
    /*
     * ⚠️ **左边要夹一下。** 划线落在正文右侧时，一张 24rem 的卡从那儿往右摆
     * 会直接跑出窗口——那正是 `audit.mjs` 会报的「元素跑出视口」。
     * 宽度和 `.note-pop` 的 `max-width` 对齐；夹不下就顶着右边沿。
     */
    const 宽 = Math.min(24 * 16, M.width * 0.6);
    const 左 = Math.max(8, Math.min(R.left - M.left, M.width - 宽 - 8));
    // `锚顶` 留给共用的 `贴住`：底下放不下时要翻到划线/选区**上面**去
    return { top: R.bottom - M.top + 6, 锚顶: R.top - M.top, left: 左 };
  }, []);

  const 摆笔记 = useCallback((mark: Mark, chapterIdx: number, el: HTMLElement) => {
    const at = 贴着(el.getBoundingClientRect());
    if (at) { set工具层(null); setPending(null); setOpenMark({ mark, chapterIdx, at }); }
  }, [贴着]);

  const reloadMarks = useCallback(async (ci: number) => {
    const request = Symbol();
    marksRequests.current.set(ci, request);
    try {
      const list = await rpc<Mark[]>('highlight.resolve', { bookId, chapterIdx: ci });
      if (marksRequests.current.get(ci) === request) setMarks((m) => ({ ...m, [ci]: list }));
    } finally {
      if (marksRequests.current.get(ci) === request) marksRequests.current.delete(ci);
    }
  }, [bookId]);

  const 划线已删 = (id: number, targetBookId: number, chapterIdx: number) => {
    if (targetBookId !== bookId) return;
    setMarks((m) => ({ ...m, [chapterIdx]: (m[chapterIdx] ?? []).filter((mark) => mark.id !== id) }));
    setOpenMark((current) => current?.mark.id === id ? null : current);
    // 另起一次读取，避免旧请求把已经删掉的划线画回来。
    void reloadMarks(chapterIdx).catch(() => {});
  };

  /**
   * 存一条新划线（带或不带笔记）。
   */
  const 存划线 = useCallback(async (color: HighlightColor, note?: string, closing = false) => {
    if (!pending) return;
    await rpc('highlight.add', {
      bookId,
      chapterIdx: pending.chapterIdx,
      charOffset: pending.offset,
      length: pending.length,
      excerpt: pending.text,
      color,
      ...(note?.trim() ? { note: note.trim() } : {}),
    });
    readingActivity();
    if (!closing) {
      setNoteWriting(false);
      setPending(current => current === pending ? null : current);
      window.getSelection()?.removeAllRanges();
    }
    await reloadMarks(pending.chapterIdx);
  }, [pending, bookId, reloadMarks, readingActivity]);

  /**
   * 把 DOM 选区换算成章内字符偏移。
   * 每个 <p> 上挂了 data-offset，就是它在 body 里的起点——
   * 渲染时扔掉了空行和缩进，光靠 DOM 顺序累加会越算越偏。
   */
  const captureSelection = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) { setPending(null); return; }

    const text = sel.toString();
    if (!text.trim()) { setPending(null); return; }

    const closestOffset = (node: Node | null) =>
      (node?.nodeType === 3 ? node.parentElement : (node as HTMLElement | null))
        ?.closest('[data-offset]') as HTMLElement | null;
    const el = closestOffset(sel.anchorNode);
    const focusEl = closestOffset(sel.focusNode);
    // 跨过插图把两段文字一起选中、或者三击落到外层混合 <p> 上时，
    // DOM 文本里少了中间标签，不能拿它去算原文偏移。
    if (!el || el !== focusEl || el.querySelector('[data-offset]')) { setPending(null); return; }

    const art = el.closest('article[data-chapter]') as HTMLElement | null;
    if (!art) { setPending(null); return; }

    const paraStart = Number(el.dataset.offset);
    // 同一句可能在段内出现多次。Range 的起点不受拖选方向和已有 mark 分片影响。
    const range = sel.getRangeAt(0);
    const before = range.cloneRange();
    before.selectNodeContents(el);
    before.setEnd(range.startContainer, range.startOffset);
    const within = before.toString().length;
    if (el.textContent?.slice(within, within + text.length) !== text) { setPending(null); return; }

    /*
     * ⚠️ **这张卡也要贴着刚选中的那句话开。**
     *
     * 它原来和笔记卡一样是 `position: sticky; top: 0`：你在半屏以下选了一句话，
     * 「划线 / 划线并写笔记」却弹在正文栏**顶端**；而且它在文档流里，
     * 弹出来还把正文整体往下推——**刚选中的那句话自己动了**。
     * 选区的矩形直接问 `Range` 要（跨行选区给的是并集，够用）。
     */
    const at = 贴着(sel.getRangeAt(0).getBoundingClientRect());
    if (!at) { setPending(null); return; }
    setOpenMark(null);
    set工具层(null);
    setPending({ chapterIdx: Number(art.dataset.chapter), offset: paraStart + within, length: text.length, text, at });
  }, [贴着]);

  /**
   * 加/撤书签。**这是一个开关，不是一个「再加一个」的按钮。**
   *
   * 原来点一下就 `bookmark.add`，图标亮 1.5 秒又灭——那个亮只是「刚才点过」，
   * 不是「这一章有书签」。于是两件事同时成立：
   *   - 看不出当前章有没有加过，
   *   - 不确定就再点一下，于是**同一章存进两条一模一样的书签**。
   * 而书签是铁律 3 的不可再生数据，重扫恢复不了，只能靠用户自己去删。
   *
   * 现在按章去重：这一章已经有书签就撤掉，没有就加。图标反映的是真实状态。
   */
  const toggleBookmark = useCallback(async () => {
    const here = bookmarks.find((m) => m.chapter_idx === idx);
    if (here) {
      /*
       * **不带 `confirmed`**：这一路是个快捷键，屏幕上一个字都不显示，
       * 而书签的笔记是铁律 3 的数据。带笔记的会被 `removeBookmark` 拦下来，
       * 那句话说清了去哪儿删——比无声删掉好。
       */
      try {
        setNotice(null);
        await rpc('bookmark.remove', { id: here.id });
      } catch (e) {
        setNotice((e as Error).message);
        return;
      }
    } else {
      await rpc('bookmark.add', {
        bookId,
        chapterIdx: idx,
        excerpt: chapter?.idx === idx ? bodyOf(chapter.text, chapter.title).trim().slice(0, 40) : undefined,
      });
      readingActivity();
    }
    setBookmarks(await rpc<Bookmark[]>('bookmark.list', { bookId }));
  }, [bookId, idx, chapter, bookmarks, readingActivity]);

  // 左右翻页：一页就是 CSS 多列里的一列，靠位移换页。
  // 不自己按行高算分页——字号行距一变就得重算，而多列由浏览器负责
  useEffect(() => {
    if (settings.mode !== 'page' || !chapter) return;
    const el = textRef.current;
    const box = bodyRef.current;
    if (!el || !box) return;
    const n = Math.max(1, Math.round(el.scrollWidth / pageStride(el)));
    setPages(n);
    // **原来这里无条件 `setPage(0)`，把上面「恢复位置」那个 effect 刚算好的页码
    // 又抹回第一页**——它跑在这之前，同一次提交里后写的赢。于是翻页模式下
    // 「回到上次读到的地方」和「上一页翻回上一章的最后一页」两件事都不生效。
    // 现在页码归零由那个 effect 负责（换章时 pendingScroll 一定会被设成 0），
    // 这里只管两件它管不了的：翻到章首往回翻，和字号变了页数缩水要夹住。
    if (toLastPage.current) { toLastPage.current = false; setPage(n - 1); }
    else setPage((p) => Math.min(p, n - 1));
  }, [settings.mode, settings.size, settings.line, chapter, shownParas]);

  const lastColumn = useRef<{ key: symbol; page: number } | null>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (settings.mode !== 'page' || !el || !chapter) {
      // 下滑和分页复用同一个 article，退出分栏后不能保留上一列的横向位移。
      el?.style.removeProperty('transform');
      lastColumn.current = null;
      return;
    }
    const prev = lastColumn.current;
    positionPage(el, page, pageStride(el), prev?.key === chapter.renderKey && Math.abs(prev.page - page) === 1);
    lastColumn.current = { key: chapter.renderKey, page };
  }, [page, settings.mode, chapter]);

  useLayoutEffect(() => {
    const anchor = 分页锚点.current;
    const article = textRef.current;
    if (!chapter || !article || settings.mode !== 'page') return;
    const saved = anchor?.chapter === chapter ? anchor : null;
    const reflow = (offset: number) => {
      const stride = pageStride(article);
      const count = Math.max(1, Math.round(article.scrollWidth / stride));
      const target = offset === 0 ? null : [...article.querySelectorAll<HTMLElement>('[data-offset]')]
        .findLast((el) => Number(el.dataset.offset) <= offset);
      const next = target ? Math.min(count - 1, pageAtTextOffset(article, target, offset, stride)) : 0;
      分页锚点.current = { chapter, offset, page: next };
      positionPage(article, next, stride, false);
      setPages(count);
      setPage(next);
    };
    if (saved?.page === null) reflow(saved.offset);
    // 窗口缩放后列宽和一页容纳的字数都可能变化。用缩放前的原文位置重新分栏。
    const offset = saved && (saved.page === page || saved.page === null) ? saved.offset : pageStartOffset(article, page);
    let width = article.clientWidth, height = article.clientHeight;
    const observer = new ResizeObserver(() => {
      if (article.clientWidth === width && article.clientHeight === height) return;
      width = article.clientWidth;
      height = article.clientHeight;
      reflow(offset);
    });
    observer.observe(article);
    return () => observer.disconnect();
  }, [纯净, chapter, settings, page]);

  /**
   * 翻页：滚动模式下直接换章；翻页模式下先在章内翻，翻到头再换章。
   * 这样同一个按键在两种模式下的行为都符合直觉。
   */
  const turn = useCallback(
    (dir: 1 | -1) => {
      if (settings.mode === 'page') {
        const next = page + dir;
        if (next >= 0 && next < pages) {
          分页锚点.current = null;
          setPage(next);
          readingActivity();
          return;
        }
        // **往前翻出章首要落在上一章的最后一页。** 原来这里直接 `go(idx - 1)`，
        // 而换章会把页码归零——用户要的是「章首前面那一页」，拿到的是上一章的
        // 第一页，**中间整章被跳过**。于是翻页模式下根本没法往回读。
        if (dir === -1 && idx > 0) toLastPage.current = true;
      }
      if (chapter && idx + dir >= 0 && idx + dir < chapter.total) readingActivity();
      go(idx + dir);
    },
    [settings.mode, page, pages, go, idx, chapter, readingActivity],
  );

  /**
   * 翻页模式下用滚轮翻页。
   *
   * 这个模式的容器是 `overflow: hidden`（内容靠 transform 横向位移），
   * 所以**滚轮原来什么都不发生**——用户下意识滚一下、页面纹丝不动，
   * 会以为程序卡了。主流阅读器里滚轮就是翻页。
   * 滚动模式不接管：那边滚轮本来就该滚，抢过来反而坏了。
   */
  const wheelAt = useRef(0);
  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      if (settings.mode !== 'page' || e.deltaY === 0) return;
      // 触控板一次手势会连发几十个 wheel 事件，不节流会一口气翻十几页
      const now = e.timeStamp;
      if (now - wheelAt.current < 220) return;
      wheelAt.current = now;
      turn(e.deltaY > 0 ? 1 : -1);
    },
    [settings.mode, turn],
  );

  useEffect(() => setPage(0), [idx]);

  /*
   * **正文一动就把笔记收掉。**
   *
   * 那张卡贴着划线的坐标开，而它挂在不滚动的那一层上——不收的话，
   * 滚两行它就**指着另一句话**了，而它看起来仍然像是那句话的批注。
   * 换章同理（`idx` 变了，那条划线已经不在屏幕上）。
   */
  useEffect(() => {
    const 要收笔记 = !!openMark;
    /*
     * ⚠️ **正在写笔记的时候不收。** 那张卡里有个打了一半的输入框，
     * 滚一下就把它连同字一起收掉，是这个仓库最忌讳的那种「悄悄丢用户打的字」。
     * 还没开始写（`!noteWriting`）才跟着滚收掉。
     */
    const 要收选区 = !!pending && !noteWriting;
    if (!要收笔记 && !要收选区) return;
    const box = bodyRef.current;
    if (!box) return;
    const 收 = () => {
      if (要收笔记) setOpenMark(null);
      if (要收选区) setPending(null);
    };
    box.addEventListener('scroll', 收, { passive: true });
    return () => box.removeEventListener('scroll', 收);
  }, [openMark, pending, noteWriting]);
  useEffect(() => setOpenMark(null), [idx]);

  const shown = useMemo(
    () => (tocFilter ? toc.filter((c) => (c.title + ' ' + (c.volume ?? '')).toLowerCase().includes(tocFilter)) : toc),
    [toc, tocFilter],
  );

  /** 目录只铺当前位置附近的一段。全铺开在 12058 章的书上要 543 ms——
   *  其中 61 ms 建节点、482 ms 给一万两千个盒子排版（实测）。
   *  `content-visibility` 只能砍到 301 ms，不够，所以开窗口。
   *  往上是按钮、往下是哨兵，跟正文分批铺开用的是同一套做法 */
  /*
   * **目录里标出哪一章有笔记。**
   *
   * 笔记面板能从笔记找到章，反过来一直不行——翻着目录看不出自己在哪儿留过东西。
   * GoodNotes 的侧栏把有批注的页标出来就是这件事。
   *
   * ⚠️ **每次打开目录都重取，不缓存到换书为止。** 划线、书签、删笔记
   * 都会改它，而这几件事在阅读器里随时发生；缓存住的话，你刚划完线打开目录，
   * 那一章还是没记号——**看起来像功能坏了**。一次分组查询而已，
   * 回来的只有「有笔记的那几章」（判据在 `core/highlight.ts` 的 `notedChapters`）。
   */
  const [有笔记的章, set有笔记的章] = useState<Record<number, { h: number; b: number }>>({});
  useEffect(() => {
    if (!tocOpen) return;
    let 作废 = false;
    void rpc<Record<number, { h: number; b: number }>>('notes.chapters', { bookId })
      .then((r) => { if (!作废) set有笔记的章(r); })
      .catch(() => { if (!作废) set有笔记的章({}); });
    return () => { 作废 = true; };
  }, [tocOpen, bookId]);

  const TOC_WINDOW = 400;
  const [tocFrom, setTocFrom] = useState(0);
  const [tocTo, setTocTo] = useState(TOC_WINDOW);
  const tocMore = useRef<HTMLButtonElement>(null);

  /** 目录上那个记号：划线几条、有没有书签。没有就返回空串 */
  const 记号 = useCallback((i: number) => {
    const 有 = 有笔记的章[i];
    if (!有) return '';
    // 书签是「有/没有」，划线才数条数——一章里夹两个书签是常事，
    // 而「2 个书签」对找回一句话没有帮助
    return [有.h ? '划线 ' + String(有.h) : '', 有.b ? '书签' : ''].filter(Boolean).join(' · ');
  }, [有笔记的章]);

  // 换书、跳章、改筛选都把窗口挪回当前章附近
  const anchor = useMemo(() => {
    if (tocFilter) return 0;
    const at = shown.findIndex((c) => c.idx === idx);
    return at < 0 ? 0 : at;
  }, [shown, idx, tocFilter]);

  useLayoutEffect(() => {
    setTocFrom(Math.max(0, anchor - 100));
    setTocTo(Math.max(TOC_WINDOW, anchor + 300));
  }, [anchor, bookId, tocOpen, tocFilter]);


  /**
   * 目录**两端都自动加载**，不用人点。
   *
   * 原来往下是自动的（哨兵），**往前却是一个按钮**——「↑ 往前 400 章」。
   * 读到中间打开目录想往回翻，就得一次次点那个按钮，而滚动这个动作本身
   * 已经表达了「我要往那边看」的意思，再要一次点击是多余的。
   *
   * 往前加载会**把内容插到滚动位置上面**，正常会导致视口跳走；
   * Chromium 的滚动锚定（overflow-anchor，默认开）会补偿掉，实测不跳。
   */
  useEffect(() => {
    const box = tocMore.current?.closest('.toc-list') ?? document.querySelector('.toc-list');
    if (!box) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          if (e.target === tocMore.current) setTocTo((n) => Math.min(shown.length, n + TOC_WINDOW));
          if (e.target === tocBack.current) setTocFrom((n) => Math.max(0, n - TOC_WINDOW));
        }
      },
      { root: box, rootMargin: '300px' },
    );
    if (tocMore.current) io.observe(tocMore.current);
    if (tocBack.current) io.observe(tocBack.current);
    return () => io.disconnect();
  }, [tocTo, tocFrom, shown.length, tocOpen]);

  const tocSlice = useMemo(() => shown.slice(tocFrom, tocTo), [shown, tocFrom, tocTo]);

  const [每行, set每行] = useState(0);
  useLayoutEffect(() => {
    const article = textRef.current;
    if (!panel || !article) return;
    const observer = new ResizeObserver(([entry]) => {
      set每行(Math.round(entry.contentRect.width / settings.size));
    });
    observer.observe(article);
    return () => observer.disconnect();
  }, [panel, chapter, settings.size, settings.mode]);

  const 记分页位置 = useCallback(() => {
    const article = textRef.current;
    if (settings.mode === 'page' && chapter && article) {
      const previous = 分页锚点.current;
      if (previous?.chapter === chapter && previous.page === null) return;
      const offset = previous?.chapter === chapter && previous.page === page
        ? previous.offset : pageStartOffset(article, page);
      分页锚点.current = { chapter, offset, page: null };
    } else {
      分页锚点.current = null;
    }
  }, [settings.mode, chapter, page]);

  const set = <K extends keyof ReadSettings>(k: K, v: ReadSettings[K]) => {
    if (k === 'mode' && v !== settings.mode) {
      progress.flush();
      const box = bodyRef.current;
      const article = textRef.current;
      if (chapter && box && article && pendingScroll === null) {
        if (settings.mode === 'page') {
          const anchor = 分页锚点.current;
          setPendingScroll(anchor?.chapter === chapter && anchor.page === page
            ? anchor.offset : pageStartOffset(article, page));
          分页锚点.current = null;
        } else if (v === 'page' || settings.mode === 'flow') {
          setPendingScroll(原位偏移(chapter.idx, box.scrollTop) ?? scrollCharacterOffset(box, article));
        }
        if (settings.mode === 'flow') setChapters([chapter]);
      }
    }
    if (settings.mode === 'page' && ['size', 'line', 'font', 'para', 'indent', 'width', 'pad'].includes(k)) {
      记分页位置();
    }
    setSettings((s) => ({ ...s, [k]: v }));
  };

  /**
   * 工具轨那几个提示里的按键，从**用户实际绑的那个**取。
   *
   * 原来是写死的「（T）」「（←）」「（B）」——恰好等于默认绑定，
   * 所以平时看不出问题；**一改绑，那句提示就在说假话**。
   * 而这几个提示是「怎么用键盘」的唯一出处（设置里那张表在另一个弹窗里）。
   * 读一次就够：改绑在设置弹窗里做，那时候阅读器不在屏幕上。
   */
  const boundKeys = useMemo(loadKeys, []);
  const night = isNightTheme(settings.theme);
  const 键 = (a: Action) => keyLabel(boundKeys[a][0]);

  const scroll = useAutoScroll({
    settings, ready: !!chapter && pendingScroll === null, failed: !!error,
    section: settings.mode === 'flow' ? 0 : idx,
    target: () => bodyRef.current,
    end: () => {
      if (moreRef.current) return flowFailed ? 'stop' : 'wait';
      if (!hasNext || !tail) return 'stop';
      go(tail.idx + 1, 0);
      return 'advance';
    },
  });
  const { setOpen: setScrollOpen } = scroll;
  function toggleScroll() {
    if (settings.mode === 'page' || error) return;
    if (!纯净 || 工具层) 只开一个('自动滚');
    scroll.toggle();
  }

  /**
   * 阅读器里**同一时刻只留一个浮层**。
   *
   * 用户的原话：「阅读界面的 modal 应该都是互斥，同时只有一个。」
   * 原来五个各有各的 state、互不知道：目录开着还能再开设置、再开搜索，
   * 三层叠在正文上，而每一个都要自己去关。
   *
   * ⚠️ **关评价要走 `closeReview`**，不是 `setReviewing(null)`——那句话是用户
   * 打的字，直接扔掉就是丢数据（本文件那条「用户在改的东西，关掉的时候要留住」）。
   */
  const 只开一个 = useCallback((which: RailPanel | '目录' | '自动滚' | '设置' | '搜索' | '书签划线' | '评价' | '朗读' | null) => {
    set工具层(which === '工具' || which === '更多' ? which : null);
    setScrollOpen(which === '自动滚');
    if (which !== '目录') setTocOpen(false);
    if (which !== '设置') setPanel(false);
    if (which !== '搜索') setFinding(false);
    if (which !== '书签划线') setShowHl(false);
    if (which !== '评价') closeReview();
    if (which !== '朗读') setTtsOpen(false);
    // 划过的那一段和点开的那条笔记也是浮在正文上的东西，一并收掉
    setPending(null);
    setNoteWriting(false);
    setOpenMark(null);
    if (which === '目录') setTocOpen(true);
    if (which === '设置') setPanel(true);
    if (which === '搜索') setFinding(true);
    if (which === '书签划线') setShowHl(true);
    if (which === '评价') openReview();
    if (which === '朗读') setTtsOpen(true);
  }, [closeReview, openReview, setScrollOpen]);

  /** 现在开着的是哪个（右轨那几个键要按它做「再点一次关掉」） */
  const 开着的 = 工具层 ? 工具层 : scroll.open ? '自动滚' : tocOpen ? '目录' : panel ? '设置' : finding ? '搜索'
    : showHl ? '书签划线' : reviewing ? '评价' : ttsOpen ? '朗读' : null;
  const 切换 = useCallback(
    (w: RailPanel | '目录' | '自动滚' | '设置' | '搜索' | '书签划线' | '评价' | '朗读') => 只开一个(开着的 === w ? null : w),
    [只开一个, 开着的],
  );
  const 切纯净 = useCallback(() => {
    记分页位置();
    只开一个(null);
    setImmersion(v => ({ ...v, active: !v.active }));
  }, [只开一个, 记分页位置]);
  /** 屏幕上浮着的东西：六个浮层，外加划过那一段的卡片和点开的那条书签/笔记 */
  const 有浮层 = 开着的 !== null || !!pending || !!openMark;
  收浮层.current = () => {
    if (!有浮层) return false;
    只开一个(null);
    return true;
  };

  const tap = useReaderTap({
    immersive: 纯净, tapTurn: immersion.tapTurn, paged: settings.mode === 'page',
    tools: 工具层 === '工具', overlay: 有浮层, show: 只开一个,
    blocked: !chapter || pendingScroll !== null,
    turn, scroller: () => bodyRef.current,
    boundary: side => {
      if (side > 0 && !moreRef.current && hasNext) turn(1);
      if (side < 0 && idx > 0) {
        turn(-1);
        restoreTo.current = 'end';
      }
    },
  });

  /** 当前这一章加过书签没有。图标亮不亮、点下去是加还是撤，都看它 */
  const markedHere = bookmarks.some((m) => m.chapter_idx === idx);

  // pointerup 之后浏览器还会发 change。换章期间若把 max 清零，滑块会把第 1 章当成新预览。
  const footTotal = chapter?.total ?? chapters[0]?.total ?? toc.length;
  use浮层焦点(panel, 设置键, 设置层);
  use浮层焦点(ttsOpen, 朗读键, 朗读层);
  /** 判据和那三层一样（开的时候进层、关掉还给那颗键），只是位置不归它管 */
  use浮层焦点(finding, 搜索键, 搜索层);
  const 评价位 = useAnchored(!!reviewing, 更多键, 评价层, 右轨);

  // 底栏按章节等权估算。分批铺开的长章只计入已显示的段落比例。
  const [readPercent, setReadPercent] = useState(0);
  useLayoutEffect(() => {
    const box = bodyRef.current;
    const article = textRef.current;
    if (!box || !article || !chapter) return;
    const loaded = chapter === tail && tailParas ? Math.min(1, shownParas / tailParas) : 1;
    let last = -1;
    const update = (fraction: number) => {
      const progress = (idx + fraction * loaded) / chapter.total;
      const percent = progress >= 1 ? 100 : Math.min(99, Math.round(progress * 100));
      if (percent === last) return;
      last = percent;
      setReadPercent(percent);
    };
    if (settings.mode === 'page') {
      update((page + 1) / Math.max(1, pages));
      return;
    }
    const first = article === box.querySelector('article');
    const measure = () => {
      const start = first ? 0 : article.offsetTop - box.offsetTop;
      const next = article.nextElementSibling;
      const end = next instanceof HTMLElement && next.matches('article')
        ? next.offsetTop - box.offsetTop : box.scrollHeight - box.clientHeight;
      const distance = end - start;
      update(distance <= 1 || box.scrollTop >= end - 1 ? 1 : Math.max(0, (box.scrollTop - start) / distance));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(article);
    observer.observe(box);
    box.addEventListener('scroll', measure, { passive: true });
    return () => { observer.disconnect(); box.removeEventListener('scroll', measure); };
  }, [chapter, idx, page, pages, settings.mode, tail, shownParas, tailParas]);

  const jumpFromToc = (index: number) => {
    记下跳转起点(index, 0);
    手动跳章(index, 0);
    search.setFilter('');
    setTocOpen(false);
  };

  return (
    <div className={纯净 ? 'reader immersive' : 'reader'}>
      {tocOpen && (
      <aside className="toc" ref={目录层} onKeyDown={tocKeys}>
        <TocHead
          bookTitle={bookTitle}
          {...search}
          count={shown.length}
          total={toc.length}
          position={`第 ${idx + 1} 章`}
          jump={{ unit: '章', max: toc.length, title: n => toc[n - 1].title, go: n => jumpFromToc(toc[n - 1].idx) }}
          onClose={() => setTocOpen(false)}
        />
        {/*
          * **把「为什么目录里全是『未识别章节』」和修法放在这里。**
          *
          * 原来只有一条死路：目录里摆着「未识别章节 1/2」，而修它的
          * 「章节怎么切…」藏在「编辑 → 文件与解析」里，要穿三层菜单。
          * 认不出章节的 txt 正是这个应用的目标用户最常见的一类书，
          * 所以在这条症状出现的地方给一个入口——不另写解析器，直接开
          * 已有的规则编辑器。规则改完由 `App.tsx` 退出并用新目录重开。
          */}
        {未识别 && (
          <div className="toc-unrecognized">
            <strong>这本书的章节标题没认出来</strong>
            <p className="muted">现在按固定字数分段，下面这些「未识别章节 N」不是真的章名。</p>
            <button className="mini" onClick={() => onChapters(bookTitle)}>换一条章节规则…</button>
          </div>
        )}
        <div className="toc-list" key={tocFilter ? 'search' : 'all'}>
          {/* 往前的哨兵。滚到这儿自动补上一段——**滚动本身就表达了「往那边看」，
              再要一次点击是多余的**。它同时也能点，理由和下面那个一样：
              窗口不可见时 Chromium 根本不算相交，IntersectionObserver 有单点失效 */}
          {tocFrom > 0 && (
            <button
              ref={tocBack}
              className="toc-more"
              onClick={() => setTocFrom((f) => Math.max(0, f - TOC_WINDOW))}
            >
              前面还有 {tocFrom} 章…
            </button>
          )}
          {tocSlice.map((c, i) => {
            const prev = i > 0 ? tocSlice[i - 1] : null;
            return (
              <div key={c.idx}>
                {c.volume && c.volume !== prev?.volume && <div className="toc-vol">{c.volume}</div>}
                <button
                  ref={!tocFilter && c.idx === idx ? curTocRef : null}
                  className={`toc-item${c.idx < idx ? ' read' : ''}`}
                  aria-current={c.idx === idx}
                  onClick={() => jumpFromToc(c.idx)}
                  title={记号(c.idx) ? c.title + '（' + 记号(c.idx) + '）' : c.title}
                >
                  <TocLabel title={c.title} query={tocFilter} number={c.idx + 1} />
                  {/* **记号要进无障碍名字，不能只是个图标。** 一个 ✎ 对读屏
                      要么被读成一串符号、要么直接没有；这一行的意思是
                      「这一章我留过东西」，那句话本身才是名字的一部分 */}
                  {记号(c.idx) && <span className="toc-mark">{记号(c.idx)}</span>}
                </button>
              </div>
            );
          })}
          {tocTo < shown.length && (
            // 既是滚到底自动加载的哨兵，也能直接点。
            // 不做成纯哨兵是因为 IntersectionObserver 有单点失效的情况——
            // 窗口不可见时 Chromium 根本不算相交，回调一次都不来
            <button
              ref={tocMore}
              className="toc-more"
              onClick={() => setTocTo((n) => n + TOC_WINDOW)}
            >
              还有 {shown.length - tocTo} 章…
            </button>
          )}
          {shown.length === 0 && <p className="muted" style={{ padding: '0.5rem 0.8rem' }}>没有匹配的章节</p>}
        </div>
      </aside>
      )}

      <div className="reader-main" ref={mainRef}
        onPointerDownCapture={e => { if (e.target === e.currentTarget) tap.down(e.nativeEvent); }}
        onClick={e => {
          // 多列的 clip-path 让左右留白命中外层，工具按钮的冒泡点击不算。
          if (纯净 && e.target === e.currentTarget && bodyRef.current) tap.click(e.nativeEvent, bodyRef.current);
        }}
      >
        <ReaderActions
          immersion={immersion} shortcut={键('immersive')} onExit={切纯净}
          panel={工具层} setPanel={set工具层} overlay={有浮层} choose={切换} close={() => 只开一个(null)}
          moreButton={更多键} right={右轨} reviewing={!!reviewing} onEdit={onEdit}
          navigation={<>
              <button onClick={onExit} title={`返回${exitLabel}（${键('exit')}）`}>{ICO.back}<span>{exitLabel}</span></button>
              <button
                ref={目录键}
                aria-current={tocOpen}
                onClick={() => 切换('目录')}
                title={`开关目录侧栏（${键('toc')}）`}
              >{ICO.toc}<span>目录</span></button>
              {settings.mode === 'page' && (
                <>
                  <button onClick={() => 手动跳章(idx - 1)} disabled={idx <= 0} title="直接跳到上一章">
                    {ICO.prev}<span>上一章</span>
                  </button>
                  <button
                    onClick={() => 手动跳章(idx + 1)}
                    disabled={!chapter || idx >= chapter.total - 1}
                    title="直接跳到下一章"
                  >
                    {ICO.next}<span>下一章</span>
                  </button>
                </>
              )}
              <button ref={设置键} aria-current={panel} onClick={() => 切换('设置')} title="纸色、字号、行距、繁简">
                {ICO.gear}<span>设置</span>
              </button>
              <NightToggle night={night} setTheme={(v) => set('theme', v)} />
              <ImmersiveToggle active={纯净} shortcut={键('immersive')} onToggle={切纯净} />
          </>}
          extra={<>
              {settings.mode !== 'page' && (
                <>
                  <button onClick={() => bodyRef.current?.scrollTo({ top: 0, behavior: 滚动方式() })} title="滚到顶部">
                    {ICO.up}<span>顶部</span>
                  </button>
                  <button onClick={() => bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: 滚动方式() })} title="滚到底部">
                    {ICO.down}<span>底部</span>
                  </button>
                </>
              )}
              {/* 追更覆盖写：重新从磁盘读这本书。打开时 stat 发现文件变过会挂提示条 */}
              <button
                onClick={() => void 刷新()}
                disabled={刷新中}
                title="重新从磁盘读取（文件被追更/替换过时用）"
              >
                {ICO.refresh}<span>{刷新中 ? '刷新中' : '刷新'}</span>
              </button>
          </>}
        >
          {/* 亮 = 这一章有书签。**再点一下是撤掉，不是再加一个** */}
          <button
            // 状态只认 `aria-current` 这一份：眼睛和读屏从此是同一件事。
            // 原来这里是纯视觉的 `.on`，右轨其余几颗两样都有，漏的正是这几颗
            aria-current={markedHere}
            onClick={() => void toggleBookmark()}
            title={
              markedHere
                ? `这一章已加书签，点一下撤掉（${键('bookmark')}）。加过的书签在旁边「书签与划线」里看`
                : `给这一章加书签（${键('bookmark')}）。书签独立于阅读进度，在旁边「书签与划线」里看`
            }
          >
            {ICO.mark}<span>{markedHere ? '撤书签' : '加书签'}</span>
          </button>
          <button
            aria-current={开着的 === '书签划线'}
            onClick={() => 切换('书签划线')}
            title="回看本书的书签与划线，以及全库笔记"
          >
            {ICO.pen}<span>书签划线</span>
          </button>
          {/* 原来这颗既没有 `.on` 也没有 `aria-current`——点开搜索层后键上
              一个像素都不变，而查看器同名那颗两样都有（两个阅读界面的分叉） */}
          <button
            ref={搜索键}
            aria-current={开着的 === '搜索'}
            onClick={() => 切换('搜索')}
            title={`在这本书里找一段话（${键('search')}）`}
          >
            {ICO.search}<span>搜索</span>
          </button>
          <button
            ref={scroll.button}
            aria-current={scroll.running}
            aria-expanded={scroll.open}
            disabled={settings.mode === 'page' || !!error}
            onClick={toggleScroll}
            title={settings.mode === 'page' ? '切换到下滑模式后可自动滚动'
              : (scroll.running ? '暂停' : '开始') + '自动滚动（' + 键('autoScroll') + '）'}
          >
            {ICO.auto}<span>自动滚</span>
          </button>
          {/* **点它是弹一层常用选项，不是直接开念。**
              用户的原话：「点击 tts 后应该会弹出语音选择、试听按钮、tts 编辑、
              语速、定时等常用选项」。开念的那个键在那一层里，摆在最上面。
              正在念的时候这个键仍然亮着（`.on`），一眼看得出开着 */}
          <button
            ref={朗读键}
            /* 原来 `.on` 绑「在不在念」、`aria-current` 绑「层开没开」——两个状态
               互相冒充：层开着还没念，键看起来是关的（实测 aria-current=true 而 class 空）。
               现在一份：**这一格是活的** = 层开着，或者正在念（关了层还在念要看得见） */
            aria-current={开着的 === '朗读' || tts.speaking || tts.paused}
            onClick={() => 切换('朗读')}
            title={
              settings.ttsEngine === 'system'
                ? '朗读：选音色、试听、语速、定时。现在用的是系统语音（离线）'
                : '朗读：选引擎、试听、语速、定时。在线引擎会把正文发到第三方服务器'
            }
          >
            {ICO.tts}<span>朗读</span>
          </button>
        </ReaderActions>

        {ttsOpen && (
          <div className="reader-panel tts-dock" ref={朗读层} aria-label="朗读">
            {/* 朗读那一整层（播放器 + 声音/节奏 + 定时）**和查看器共用一份**，
                整段判据在 `TtsLayer.tsx` 上面 */}
            <TtsLayer
              收起={() => 切换('朗读')}
              tts={tts}
              settings={settings}
              set={set}
              正文={chapter?.text ?? ''}
              起点={() => {
                const art = textRef.current;
                const box = bodyRef.current;
                if (!art || !box || !chapter) return 0;
                const offset = settings.mode === 'page' ? pageStartOffset(art, page)
                  : scrollCharacterOffset(box, art, SCROLL_TARGET_INSET_PX);
                return offset && chapter.text.startsWith(chapter.title) ? chapter.title.length + offset : offset;
              }}
              onManage={() => set管引擎(true)}
              计时={计时}
            />
          </div>
        )}

        {panel && (
          <div className="reader-panel read-options" ref={设置层}>
            <ReadSettingsPanel
              immersion={immersion} setImmersion={setImmersion}
              收起={() => 切换('设置')}
              settings={settings}
              set={set}
              能改正文
              每行={每行}
              模式={['scroll', 'flow', 'page']}
              繁简={{
                值: convert,
                改: async (m) => {
                  setConvert(m);
                  await rpc('convert.set', { bookId, mode: m });
                  // **这是第二处 setChapter，而且故意不设 pendingScroll。**
                  // 量页数那个 effect 靠「换章时 pendingScroll 一定是 0」把页码交给
                  // 恢复位置那个 effect；这条路不是换章，是同一章换个字体转换，
                  // 落到 `setPage(p => Math.min(p, n-1))` 保住当前页正是想要的。
                  // 再加 setChapter 的地方要想清楚落哪一页，别默认照抄这一处。
                  const loaded = await loadChapter(bookId, idx);
                  marksRequests.current.clear();
                  setMarks({ [idx]: loaded.marks });
                  setChapters([prepareChapter(loaded.chapter)]);
                },
              }}
            />
          </div>
        )}

        {/* **书内搜索挂在 `.reader-main` 上，不在 `.reader-body` 里面。**
            翻页模式下 `.reader-body` 带着 `clip-path`（裁掉左右两条给工具轨让出来
            的白边，见 styles.css），而 clip 会连着裁**所有后代**——`.find-panel`
            正是绝对定位在右边那条带子上，右侧 83px 连边框带阴影一起没了。
            其余浮层（`.reader-panel` / `.reader-rail`）本来就挂在这一层，
            把它挪上来是归位，不是绕开。 */}
        {/* **评价卡片落在正文栏右下角**，和点开它的那个键（右轨的「评价」）在一起。
            原来是 sticky 在正文**顶上**、而且是 `.reader-body` 的直接子元素——
            那一层是整个窗口宽，于是卡片从左边缘铺到右边缘，比它压着的那张纸还宽。
            挪到 `.reader-main` 这一层还有第二个理由：翻页模式下 `.reader-body`
            带着 `clip-path`，会连着裁掉所有后代（书内搜索当年就栽在这上面）。 */}
        {reviewing && (
          <ReviewCard
            bookId={bookId}
            bookTitle={bookTitle}
            value={reviewing}
            onChange={setReviewing}
            onDone={() => setReviewing(null)}
            boxRef={评价层}
            style={评价位}
          />
        )}
        {pending && (
          /* **贴着刚选中的那句话开**，不是钉在正文栏顶端——整段理由在 `贴着` 上面。
             和笔记卡同一层（`.reader-main`）：`.reader-body` 在翻页模式下带着
             `clip-path`，会连着裁掉所有后代。 */
          <div
            className="note-pop note-pick card" role="dialog" aria-label="刚划的这一段"
            ref={贴住}
            data-anchor-top={pending.at.锚顶}
            data-anchor-bottom={pending.at.top}
            data-anchor-left={pending.at.left}
            style={{ top: pending.at.top, left: pending.at.left }}
          >
            <HighlightPickCard
              key={[pending.chapterIdx, pending.offset, pending.length].join(':')}
              摘录={pending.text}
              存划线={存划线}
              取消={() => { setNoteWriting(false); setPending(null); window.getSelection()?.removeAllRanges(); }}
              写笔记状态变化={setNoteWriting}
            />
          </div>
        )}

        {/*
          * 点了带笔记的划线：**笔记就开在这条划线底下**，不在正文栏顶端。
          * 删是这里一个写明白的按钮——原来点一下就把划线和笔记一起删了，
          * 而在划过的字上点一下（想看看当时写了什么）是再自然不过的动作，
          * 代价却是笔记直接消失、没有撤销。
          *
          * 卡片里**不重复那句原文**：它就在卡片上面一行，划着线。
          */}
        {openMark && (
          <div
            className="note-pop card" role="dialog" aria-label="这条划线的笔记"
            ref={贴住}
            data-note-target={openMark.mark.id}
            data-anchor-top={openMark.at.锚顶}
            data-anchor-bottom={openMark.at.top}
            data-anchor-left={openMark.at.left}
            style={{ top: openMark.at.top, left: openMark.at.left, '--note-color': 实色(openMark.mark.color, 色板) } as CSSProperties}
          >
            {/* 卡片里面**两个阅读界面共用一份**（`NoteCard`）：看笔记、写笔记、
                换颜色、删。往哪儿贴是这边自己的事（`贴住`），那部分不共用 */}
            <NoteCard
              key={openMark.mark.id}
              笔记={openMark.mark.note}
              颜色={openMark.mark.color}
              存笔记={async (note) => {
                const id = openMark.mark.id;
                await rpc('highlight.setNote', { id, note: note || null });
                /*
                 * **只更新还是同一条划线的那张卡。**
                 * 这条回调可能在这张卡已经换到另一条划线之后才回来
                 * （草稿是在换之前存的）——那时候把新那条的笔记改成旧草稿，
                 * 就成了「存 A 的字、写在 B 上」。
                 */
                setOpenMark((m) => (m && m.mark.id === id ? { ...m, mark: { ...m.mark, note: note || null } } : m));
                await reloadMarks(openMark.chapterIdx);
              }}
              改颜色={async (c) => {
                const id = openMark.mark.id;
                await rpc('highlight.setColor', { id, color: c });
                setOpenMark((m) => (m?.mark.id === id ? { ...m, mark: { ...m.mark, color: c } } : m));
                await reloadMarks(openMark.chapterIdx);
              }}
              删掉={async () => {
                const id = openMark.mark.id;
                await rpc('highlight.remove', { id, confirmed: true });
                划线已删(id, bookId, openMark.chapterIdx);
              }}
              关闭={() => setOpenMark(null)}
            />
          </div>
        )}
        {finding && (
          <FindInBook
            层Ref={搜索层}
            搜={(query) => rpc<Hit[]>('search.inBook', { bookId, query })}
            上限={500}
            onReturn={回跳起点?.bookId === bookId ? 返回跳转前 : undefined}
            onJump={(h, 词, first) => {
              CSS.highlights.delete('reader-match');
              match.current = null;
              const target = chapters.find((c) => c.idx === h.chapterIdx);
              const hit = target && h.ordinal ? 第n处(target.title, target.paras, 词, h.ordinal) : null;
              if (first) 记下跳转起点(h.chapterIdx, 回跳起点 ? hit?.offset : undefined);
              if (hit) {
                match.current = { ...hit, idx: h.chapterIdx, length: 词.length };
                set落点计划(null);
                手动跳章(h.chapterIdx, hit.heading ? 0 : hit.offset + hit.within);
              } else {
                set落点计划(h.ordinal ? { 章: h.chapterIdx, 词, 第几: h.ordinal } : null);
                if (h.chapterIdx !== idx || !h.ordinal) 手动跳章(h.chapterIdx, 0);
              }
            }}
            onClose={() => setFinding(false)}
          />
        )}

        <div
          className={`reader-body${settings.mode === 'page' ? ' page-mode' : settings.mode === 'flow' ? ' flow-mode' : ''}`}
          ref={bodyRef}
          tabIndex={-1}
          style={{ position: 'relative' }}
          onWheel={onWheel}
          onPointerDownCapture={e => tap.down(e.nativeEvent)}
          onClick={e => tap.click(e.nativeEvent, e.currentTarget)}
        >


          {/* 读完了，问一句。**不是弹窗**——弹窗会挡住刚读完的最后一段，
              而人读完最后一句话时往往还想再看一眼 */}
          {error && <p className="danger" style={{ textAlign: 'center' }}>读取失败：{error}</p>}
          {notice && <p className="danger" style={{ textAlign: 'center' }}>{notice}</p>}
          {待刷新 && (
            <p className="muted" style={{ textAlign: 'center' }}>
              文件在外部被更新过（追更/替换）。
              <button className="refresh-act" onClick={() => void 刷新()} disabled={刷新中}>
                {刷新中 ? '刷新中…' : '刷新读取'}
              </button>
            </p>
          )}
          {刷新消息 && <p className="muted" style={{ textAlign: 'center' }}>{刷新消息}</p>}
          {!chapter && !error && <p className="muted" style={{ textAlign: 'center' }}>正在读取…</p>}
          {/* 一章一张纸。「按章」和「左右翻」永远只有一张，DOM 和以前一样；
              「无限下滑」滚到底就在后面再接一张 */}
          {chapters.map((f, fi) => {
            const mine = marks[f.idx] ?? NO_MARKS;
            // **只有最后一张是分批铺的**，上面那几张你已经滚过去了，一定铺全了
            const visible = fi === chapters.length - 1 ? Math.min(shownParas, f.paras.length) : f.paras.length;
            return (
            <article
              key={f.idx}
              className="reader-text"
              data-chapter={f.idx}
              ref={f.idx === idx ? textRef : undefined}
              onMouseUp={captureSelection}
            >
              <h2>{f.title}</h2>
              {/*
                * **划线漂了要说一声。**
                *
                * `highlight.resolve` 会核对那个位置的文字还是不是当初划的那段，
                * 对不上就标 `intact: false`——`core/highlight.ts` 的注释写着
                * 「漂了不猜也不删：只标 intact，**由界面照实说明**」。
                * 而界面只拿它做了过滤（`sliceByMarks` 只画 intact 的），
                * 一个字都没说。用户看到的是自己划的那道线凭空没了，
                * 而划线是铁律 3 里重扫恢复不了的数据——最容易让人以为丢了。
                *
                * 会漂的原因都是用户自己的动作：改了章节规则重新解析、
                * 开关了正文净化、切了繁简。所以这句话要点出「正文变过」。
                */}
              {mine.some((m) => !m.intact) && (
                <p className="muted" style={{ fontSize: '0.8rem', textAlign: 'center' }}>
                  这一章有 {mine.filter((m) => !m.intact).length} 条划线对不上原文了（正文变过：换过章节规则、改过正文净化或繁简）。没有画在正文上，免得标错地方——原文和笔记都还在「书签划线」里。
                  {/*
                    * **这句话原来到此为止**：说完就没了，笔记还在、指着哪句话没人知道。
                    * 而修它不用猜——`excerpt` 当初就是按原样存下来当锚的，
                    * 正文只是挪了位置的话，那段字多半还在这一章里。
                    * ⚠️ 「正好一处」才改，出现两次的一律不动（判据在 `core/highlight.ts`
                    * 的 `reanchor`）——**猜错了是把笔记贴到另一句话上**，
                    * 比画不出来难看得多，而且看不出来。所以这里照实报三个数。
                    */}
                  {' '}
                  <button
                    className="mini"
                    disabled={正在对}
                    onClick={() => void (async () => {
                      set正在对(true);
                      try {
                        const r = await rpc<{ fixed: number; ambiguous: number; gone: number }>(
                          'highlight.reanchor', { bookId, chapterIdx: f.idx },
                        );
                        await reloadMarks(f.idx);
                        set对完(
                          r.fixed === 0 && r.ambiguous === 0 && r.gone === 0 ? '没有需要重对的。'
                          : `对上了 ${r.fixed} 条`
                            + (r.ambiguous ? `；有 ${r.ambiguous} 条那段字在这一章出现不止一次，没敢动` : '')
                            + (r.gone ? `；有 ${r.gone} 条的原文找不到了` : '') + '。',
                        );
                      } catch (e) {
                        set对完('重对失败：' + (e as Error).message);
                      } finally {
                        set正在对(false);
                      }
                    })()}
                  >
                    {正在对 ? '正在找…' : '试着重新对上'}
                  </button>
                </p>
              )}
              {/*
                * ⚠️ **结果那句话要摆在提示外面。**
                * 它原来在上面那个 `<p>` 里，而那个 `<p>` 的条件是「还有对不上的」——
                * **全都对上了的时候整块消失，把「对上了 N 条」一起带走**：
                * 用户点完只看见划线冒出来，没有一句确认。
                * 而恰恰是这一支最需要确认：另外两支（有没敢动的、有找不到的）
                * 提示还在，消息反而留得住。探针就是这么抓到的。
                */}
              {对完 && (
                <p className="muted" style={{ fontSize: '0.8rem', textAlign: 'center' }}>{对完}</p>
              )}
              {Array.from({ length: Math.ceil(visible / BLOCK_SIZE) }, (_, block) => {
                const from = block * BLOCK_SIZE;
                const to = Math.min(visible, from + BLOCK_SIZE);
                const speaking = f.idx === idx && speakingOffset !== null
                  && speakingOffset >= f.paras[from].offset && speakingOffset <= f.paras[to - 1].offset;
                return <ParagraphBlock key={from} f={f} from={from} to={to} mine={mine}
                  speakingOffset={speaking ? speakingOffset : null} 色板={色板} 摆笔记={摆笔记} />;
              })}
            </article>
            );
          })}
          {/* 哨兵**在所有纸的下面，不在某一张里面**：它要同时管两件事——
              「这一章还没铺完」和「无限下滑该接下一章了」。左右翻页不铺它，
              那边分批由页码驱动（多列布局下这个 div 会白占一整列） */}
          {settings.mode !== 'page' && (shownParas < tailParas || (settings.mode === 'flow' && hasNext)) && (
            <div ref={moreRef} className="muted" style={{ textAlign: 'center', padding: '1rem' }}>
              {shownParas < tailParas ? '正在加载正文…' : flowFailed ? (
                <>
                  <span role="status">下一章加载失败。</span>
                  {' '}<button className="mini" onClick={() => void appendNext(true)}>重试</button>
                </>
              ) : '正在加载下一章…'}
            </div>
          )}
        </div>

        {/*
          * **在线朗读挂了要说一声。**
          *
          * `useTts` 一直在算 `fellBack`（注释就写着「界面上说一声」），
          * 而在补上下面这块之前，整个渲染进程**一次都没渲染过它**——于是实际发生的是：
          * 在线声音念着念着突然变成系统语音，没有任何解释。用户只会以为是自己设置错了，
          * 或者干脆觉得这个功能坏了。
          *
          * 说法上不摆原始报错（「429」对人没意义），先说发生了什么、再说怎么办。
          */}
        {/* 不放「去设置」按钮：这里是全屏阅读器，够不到应用设置——给一个点了没反应的按钮比不给更糟。
            指的那条路是**同一个朗读面板里的「管理引擎…」**（`onManage` 在这儿接着 `TtsLayer`），
            所以这句话把人送到真够得着的地方，不是送到书架另一头。
            这条提示会在下次开始或停止朗读时自己消失（useTts 里两处都会重置） */}
        {tts.fellBack && (
          <div className="tts-fallback" role="status">
            在线朗读没能继续，<strong>已经换成系统语音接着念</strong>。要换个引擎：在朗读面板里点「管理引擎…」。
            {/* 原始那句（429、连接被拒之类）对人没意义，所以不印在正文上；
                排查时又得有，就挂在悬停里——和 TtsPanel 那条回退提示同一个判据 */}
            <span className="muted" title={tts.fellBack}>　（悬停看原因）</span>
          </div>
        )}

        {/* 右下角那个百分比角标删了：**底部这条已经有百分比**，两处说同一件事。
            留下的是能拖的这条——它既是显示也是控件，角标只能看 */}
        {scroll.open && <ScrollDock scroll={scroll} settings={settings}
          change={v => set('autoScroll', v)} />}
        <ReaderPager
          immersive={纯净} toolsOpen={工具层 === '工具'}
          seek={{
            unit: '章', index: idx, total: footTotal, percent: readPercent,
            titleAt: i => toc[i]?.title || (i === chapter?.idx ? chapter.title : undefined),
            toc: () => 切换('目录'), go: jumpFromToc,
          }}
          unit={settings.mode === 'page' ? '页' : '章'}
          position={settings.mode === 'page' ? `${page + 1} / ${pages} 页` : undefined}
          previous={settings.mode === 'page'
            ? { run: () => turn(-1), disabled: idx <= 0 && page <= 0, title: '上一页（翻到头会退到上一章）' }
            : { run: () => 手动跳章(idx - 1), disabled: idx <= 0, title: `上一章（${键('prev')}）` }}
          next={settings.mode === 'page'
            ? { run: () => turn(1), disabled: !chapter || (idx >= chapter.total - 1 && page >= pages - 1), title: '下一页（翻到底会进下一章）' }
            : { run: () => 手动跳章(idx + 1), disabled: !chapter || idx >= chapter.total - 1, title: `下一章（${键('next')}）` }}
        >
          {查阅中 && <ResumeFromLookup disabled={!chapter || pendingScroll !== null} onResume={从这里继续读} />}
          {回跳起点?.bookId === bookId && (
            <button
              type="button"
              className="foot-return"
              onClick={返回跳转前}
              title={回跳起点.target}
            >
              返回原处
            </button>
          )}
        </ReaderPager>
      </div>

      {/* 引擎管理。**和「设置 · 阅读」里是同一个组件**，不另抄一份——
          用户在阅读器里想改引擎，不该被赶回书架的设置弹窗 */}
      {管引擎 && (
        <TtsEnginesModal settings={settings} setSettings={setSettings} onClose={() => set管引擎(false)} />
      )}

      {showHl && (
        <HighlightsPanel
          bookId={bookId}
          onHighlightRemoved={划线已删}
          跳到别的书={onOpenBook}
          chapters={toc}
          onClose={() => {
            setShowHl(false);
            // 面板里能删书签，删完右轨那个图标得跟着灭
            void rpc<Bookmark[]>('bookmark.list', { bookId }).then(setBookmarks);
          }}
          onReturn={返回跳转前}
          onJump={(to, offset, _id, first) => {
            if (first) 记下跳转起点(to);
            if (to !== idx) 手动跳章(to, offset);
            else go(to, offset);
          }}
        />
      )}
    </div>
  );
}
