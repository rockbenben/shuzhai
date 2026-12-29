import { useEffect, useState } from 'react';
import {
  DEFAULT_HIGHLIGHT_PALETTE, highlightSwatch, 解析矩形, type Highlight, type HighlightSwatch,
} from '../core/highlight-data.ts';
import { rpc } from './rpc.ts';

const 查色 = (id: string, palette: readonly HighlightSwatch[]) =>
  palette.find((swatch) => swatch.id === id) ?? palette.find((swatch) => swatch.id === 'yellow')
  ?? DEFAULT_HIGHLIGHT_PALETTE[0];

export const 实色 = (id: string, palette = DEFAULT_HIGHLIGHT_PALETTE): string => 查色(id, palette).hex;

function 半透明({ id, hex }: HighlightSwatch): string {
  const rgb = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
  return 'rgba(' + rgb.join(', ') + (id === 'yellow' ? ', .35)' : ', .32)');
}

export const 底色 = (id: string, palette = DEFAULT_HIGHLIGHT_PALETTE): string => 半透明(查色(id, palette));

let 色板缓存 = DEFAULT_HIGHLIGHT_PALETTE;
let 请求序号 = 0;
const 色板订阅 = new Set<(palette: readonly HighlightSwatch[]) => void>();

function 发布色板(palette: HighlightSwatch[]) {
  色板缓存 = palette;
  for (const update of 色板订阅) update(palette);
}

export async function 保存划线色板(colors: HighlightSwatch[], expected: string) {
  const palette = await rpc<HighlightSwatch[]>('highlight.savePalette', { colors, expected });
  ++请求序号;
  发布色板(palette);
}

export function use划线色板() {
  const [palette, setPalette] = useState(色板缓存);
  useEffect(() => {
    色板订阅.add(setPalette);
    setPalette(色板缓存);
    const seq = ++请求序号;
    // 每次打开都读一次，外部接口和恢复备份也可能修改色板。
    void rpc<HighlightSwatch[]>('highlight.palette').then((current) => {
      if (seq === 请求序号) 发布色板(current);
    }).catch(() => { /* 读取失败时保留最近一次取到的色板 */ });
    return () => { 色板订阅.delete(setPalette); };
  }, []);
  return palette;
}

/**
 * EPUB 的划线：**用原生的 CSS Custom Highlight API 画**。
 *
 * ── 为什么不是 epub.js 那套 ────────────────────────────
 *
 * epub.js 有 `rendition.annotations.highlight`，但**这个构建里画不出来**：
 * 当场量的——`annotations.add` 之后标注表里确实多了一条，而 iframe 的 body
 * 一个字节都没变、`svg` 还是 0 个；`Contents.highlight` 压根 `undefined`
 * （它依赖 `marks-pane`，那个包没打进来）。
 *
 * ── 为什么原生那套更合适 ──────────────────────────────
 *
 * Electron 44 = Chrome 152，`CSS.highlights` 是有的（在 iframe 里也量过；
 * 43 = Chrome 150 时量的，升到 152 之后 `notes.mjs` 那条端到端又跑过一遍）。
 * 它**不往文档里插任何节点**：不改 DOM 就不会碰坏 epub.js 的分页，
 * 重排、翻页、改字号之后也不用重算坐标——而 marks-pane 那套画的是绝对定位的方块，
 * 每次重排都要重画一遍。
 *
 * 锚点是 **CFI range**（`epubcfi(/6/6!/4/4,/1:2,/1:12)`），epub.js 自带：
 * `contents.cfiFromRange(range)` 算出来，`contents.range(cfi)` 还原回去——
 * 量过一次，还原出来的文字和选中的**一字不差**。
 */
/*
 * ⚠️ **行的形状引 core 那一份，不在这儿另写。**
 * `dup-decls.mjs` 盯着「同一个 rpc 两种返回类型」——`HighlightsPanel` 当年
 * 手抄了一个 `Row`，而它已经**掉了 `cfi` 这一列**（抄的时候还没有）。
 * 加一个字段就会漏改一处，而且不报错。
 */

/**
 * **画划线要的两样东西**：往哪个文档里画，以及怎么把一条划线还原成 Range。
 *
 * ⚠️ **收成这个形状是为了让 EPUB 和 PDF 共用一份画法。** 两者的**锚**完全不同
 * （EPUB 是 CFI，PDF 是「页 + 页内偏移 + 长度」），但**画法一模一样**：
 * 按颜色分组塞进 `CSS.highlights`。原来这三个函数直接收 epub.js 的 `Contents`，
 * PDF 想用就只能抄一份——这个仓库被「抄第二份」咬过三次。
 *
 * 于是把「怎么还原」抽成一个回调，剩下的（注样式、按色分组、清干净再画、
 * 拿矩形做命中）三种界面一个字都不分叉。
 */
export interface 画布 {
  document: Document;
  /** 把一条划线还原成 Range。还原不出来回 null（**别猜，也别夹**） */
  还原: (h: Highlight) => Range | null;
  /**
   * 这一条**归不归现在这一屏管**。不给就是「都归」。
   *
   * ⚠️ **这个判断不能省，否则「漂了」会满口胡说。** PDF 那半的划线是整本一起取的
   * （一叠里同时露着好几页），而**没滚到的页还没铺文字层**——那些划线当然还原不出来，
   * 但它们**没坏**，只是还没轮到。不分开的话，一本书刚打开就报
   * 「有 37 条划线对不上」，而实际上一条都没坏。
   *
   * 「没坏但报成坏了」比不报更糟：它会让人真的以为笔记丢了。
   */
  管得着?: (h: Highlight) => boolean;
}

/** 画高亮用的名字。**一个 `Highlight` 装一种样子**，所以按「颜色 + 有没有笔记」分组 */
const 名 = (key: string) => 'shuzhai-' + key;

/** 带笔记的划线沿用原色，再加下划线。 */
export function 划线样式(palette = DEFAULT_HIGHLIGHT_PALETTE): string {
  const swatches = new Map(DEFAULT_HIGHLIGHT_PALETTE.map((swatch) => [swatch.id, swatch]));
  for (const value of palette) {
    // 这些值会写进样式表，选择器和色值只能用已校验的格式。
    const swatch = highlightSwatch(value);
    if (swatch) swatches.set(swatch.id, swatch);
  }
  return [...swatches.values()].flatMap((swatch) => {
    const { id } = swatch;
    const background = 半透明(swatch);
    return [
      '::highlight(' + 名(id) + '){background:' + background + '}',
      '::highlight(' + 名(id + '-note') + '){background:' + background
        + ';text-decoration:underline;text-decoration-thickness:2px}',
    ];
  }).join('') + '::highlight(' + 名('flash') + '){background:rgba(200,120,40,.55)}';
}

/**
 * 把这一节的划线画上去。
 *
 * @returns 哪几条**还原不出来**（书换过一版、CFI 解析不了）——由界面照实说一句，
 *          判据抄 txt 那边「划线漂了要说一声」那条：**不猜也不删**。
 */
export function 画划线(c: 画布, 全部: Highlight[], palette = DEFAULT_HIGHLIGHT_PALETTE): number[] {
  const d = c.document;
  const win = d.defaultView as (Window & typeof globalThis) | null;
  if (!win?.CSS?.highlights) return [];

  let style = d.getElementById('shuzhai-hl-style');
  if (!style) {
    style = d.createElement('style');
    style.id = 'shuzhai-hl-style';
    d.head.appendChild(style);
  }
  const css = 划线样式(palette);
  if (style.textContent !== css) style.textContent = css;

  const colorIds = new Set(palette.map(({ id }) => id));
  const 按色 = new Map<string, Range[]>();
  const 漂了: number[] = [];
  for (const h of 全部) {
    const 归这屏管 = c.管得着?.(h) ?? true;
    let r: Range | null;
    try { r = c.还原(h); } catch { r = null; }
    // 不归这一屏管的还原不出来是正常的（还没滚到那一页），不算「漂了」
    if (!r) { if (归这屏管) 漂了.push(h.id); continue; }
    // 认不出的颜色退回黄的（库里那一列是 string，老数据和外部工具都可能写进来），
    // 但**带不带笔记这一位照留**——否则写过笔记的那条又变回「没笔记的样子」
    const 色 = colorIds.has(h.color) ? h.color : 'yellow';
    const k = 色 + (h.note ? '-note' : '');
    const 组 = 按色.get(k) ?? [];
    组.push(r);
    按色.set(k, 组);
  }
  // **先清干净再画**：不清的话删掉一条之后它还留在屏幕上
  清划线(c);
  for (const [k, rs] of 按色) {
    const H = (win as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight;
    win.CSS.highlights.set(名(k), new H(...rs) as never);
  }
  return 漂了;
}

/** 离开这一节时清掉——不清的话下一节会顶着上一节的高亮 */
function 清划线(c: 画布): void {
  const win = c.document.defaultView as (Window & typeof globalThis) | null;
  if (!win?.CSS?.highlights) return;
  win.CSS.highlights.forEach((_, key) => {
    if (key.startsWith(名('')) && key !== 名('flash')) win.CSS.highlights.delete(key);
  });
}

/**
 * 点在哪条划线上。
 *
 * ⚠️ **原生高亮不产生任何元素**，所以没有 `event.target` 可用——
 * 只能拿点的坐标去和每条 Range 的矩形比。这是这套画法唯一比
 * 「往文档里插 `<mark>`」麻烦的地方，而它换来的是不碰 DOM。
 *
 * 从后往前找：后画的压在上面，重叠时该命中最上面那条。
 */
export function 命中(c: 画布, x: number, y: number, 全部: Highlight[]): Highlight | null {
  for (let i = 全部.length - 1; i >= 0; i--) {
    const h = 全部[i];
    let r: Range | null;
    try { r = c.还原(h); } catch { r = null; }
    if (!r) continue;
    for (const box of Array.from(r.getClientRects())) {
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) return h;
    }
  }
  return null;
}


/**
 * **跳过去之后，让人看见落在哪一条上。**
 *
 * ── 为什么要有这一下 ─────────────────────────────────
 *
 * 从笔记面板点「跳转」，原来只跳到那一**节**的开头。txt 那边一直是精确的
 * （`pendingScroll` 按段落偏移定位），而查看器**把 `charOffset` 整个丢了**——
 * 一节在滚动档下量到过 14000px 高，那条划线可能在几千像素之外，
 * 屏幕上是一段陌生的正文，而用户以为自己点错了。
 *
 * 两件事：**滚过去**（`block: 'center'`，前后文都看得到，判据同目录那条）、
 * **闪一下**（一屏上可能有好几条划线，不闪的话「哪条是我点的」还是没答案）。
 *
 * ⚠️ **闪的是另起一个 highlight 组，不是改那条划线的颜色**——
 * 改颜色会写库，而这只是一次「看这儿」。1.4 秒后自己撤掉。
 */
export function 闪一下(c: 画布, r: Range): void {
  const win = c.document.defaultView as (Window & typeof globalThis) | null;
  const 目标 = (r.startContainer.nodeType === Node.ELEMENT_NODE
    ? (r.startContainer as Element)
    : r.startContainer.parentElement) ?? null;
  目标?.scrollIntoView?.({ block: 'center' });
  if (!win?.CSS?.highlights) return;
  try {
    const H = (win as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight;
    const flash = new H(r) as never;
    win.CSS.highlights.set(名('flash'), flash);
    /*
     * ⚠️ **定时器排在顶层窗口，不能排在 iframe 里。**
     *
     * 当场量的：在 EPUB 那个 iframe 里 `w.setTimeout(..., 300)`，
     * 一秒半之后回调**一次都没跑**；而从顶层调 `w.CSS.highlights.delete`
     * 立刻生效。也就是说**子框架的定时器被冻住了**，
     * 而 `CSS.highlights` 那个注册表本身好好的。
     *
     * 这是「窗口不可见时 rAF 一帧都不跑」的同族（`docs/lessons.md` 搜 `rAF`）——
     * 后果一样阴：闪一下**闪上去就撤不掉**，那条划线从此顶着一片深橙色，
     * 看起来像划线的颜色坏了。
     */
    setTimeout(() => { try { if (win.CSS.highlights.get(名('flash')) === flash) win.CSS.highlights.delete(名('flash')); } catch { /* 页面换了就算了 */ } }, 1400);
  } catch { /* 闪不出来不该连累跳转本身 */ }
}

/** 框选出来那块的类名。画、清、命中三处共用这一个字符串 */
export const RECT_CLASS = 'hl-rect';

/**
 * **在给定的一截 DOM 里数出第 n 处文字，换成一个 Range。**
 * 搜索结果「跳过去」用的是它（`FindInBook` 把 `ordinal` 一路递到这儿）。
 *
 * ── 为什么不带着字符偏移跳 ──────────────────────────
 *
 * 那个偏移得在「搜它时用的那份文本」和「画出来的那份」之间对得上，
 * 而这个仓库里有**两把尺**：`pdf-text.ts` 顶上明写着它的偏移认的是
 * 「文字层里所有文本节点拼起来」，而搜 PDF 正文用的是
 * `getTextContent().items` 拼的那串——`hasEOL` 和 marked content 会让两者
 * **差几个字**。差几个字不报错，只是落到别处去
 * （`lessons.md`「偏移量是字节，不是字符」是同一族）。txt 那边更绕：
 * 搜的时候手里是**文件字节**偏移，屏幕上要的是**清洗后、剥掉标题的正文里的
 * 字符**偏移，中间还隔着解码、净化规则改长度、繁简字形三道。
 *
 * 「第几处」是**维度为零**的：两边各自在自己那份文本里按顺序数同一个词，
 * 数到第 n 个就落在第 n 个。所以搜法那边只需要多带一个整数。
 *
 * ⚠️ **数不上就回 `null`，别夹、别猜第一处。** 同 `造Range` 那句
 * 「越界要回 null」：落到章首只是「今天的样子」，落到别处是新添的错。
 *
 * ⚠️ **`根` 必须圈到只盖住正文**。两处都会踩到：find 面板自己就写着那个词
 * （不圈住等于搜到搜索结果那一列上），而 txt 的无限下滑一屏挂着好几章
 * （`Reader.tsx` 为同一件事写过一段「只在这一章里面找」）。
 */
export function 找第几处(根: ParentNode, 词: string, 第几: number): Range | null {
  if (!词 || 第几 < 1) return null;
  const 头 = 根.nodeType === Node.DOCUMENT_NODE ? (根 as Document).documentElement : (根 as Node);
  const doc = 头?.ownerDocument;
  if (!doc || !头) return null;

  const 表: Text[] = [];
  let 全文 = '';
  const 走 = doc.createTreeWalker(头, NodeFilter.SHOW_TEXT);
  for (let x = 走.nextNode(); x; x = 走.nextNode()) {
    const t = x as Text;
    if (t.nodeValue) { 表.push(t); 全文 += t.nodeValue; }
  }

  let 起 = -1;
  let 数 = 0;
  for (let at = 全文.indexOf(词); at >= 0; at = 全文.indexOf(词, at + 词.length)) {
    if (++数 === 第几) { 起 = at; break; }
  }
  if (起 < 0) return null;

  /** 全文里的第几位 → (哪个文本节点, 节点内第几位) */
  const 定 = (位: number): { n: Text; off: number } | null => {
    let 累 = 0;
    for (const t of 表) {
      const 长 = t.nodeValue?.length ?? 0;
      if (位 <= 累 + 长) return { n: t, off: 位 - 累 };
      累 += 长;
    }
    return null;
  };
  const a = 定(起);
  const b = 定(起 + 词.length);
  if (!a || !b) return null;
  const r = doc.createRange();
  try {
    r.setStart(a.n, a.off);
    r.setEnd(b.n, b.off);
  } catch { return null; }
  return r;
}

/**
 * **PDF 的矩形摘录怎么画。**
 *
 * 文字划线那套（`画划线`）用的是原生 `CSS.highlights`，而它需要一个 `Range`——
 * **框选根本没有 Range**（扫描页上一个文本节点都没有），所以这一种只能
 * 往页壳里插一个绝对定位的 div。
 *
 * ⚠️ **位置用百分比，不用像素。** 库里存的就是归一化坐标，直接变成 `%` 之后
 * **缩放、改窗口大小、重新渲染都不用重算**——而像素坐标每一次都得重算，
 * 漏算一次就是一个贴在别处的框。（`.pdf-page` 本来就是 `position: relative`。）
 *
 * ⚠️ **先清干净再画**，同 `画划线`：不清的话删掉一条之后它还留在屏幕上。
 * 而且 pdf.js 是滑到哪铺到哪，同一页会重铺好几次。
 */
export function 画矩形(舞台: HTMLElement | null, 全部: Highlight[], palette = DEFAULT_HIGHLIGHT_PALETTE): void {
  if (!舞台) return;
  for (const 壳 of Array.from(舞台.querySelectorAll<HTMLElement>('.pdf-page'))) {
    for (const 旧 of Array.from(壳.querySelectorAll('.' + RECT_CLASS))) 旧.remove();
    const n = Number(壳.dataset.n ?? '');
    const 页 = Number.isFinite(n) && n > 0 ? n : 1;
    for (const h of 全部) {
      if (h.chapter_idx !== 页) continue;
      const r = 解析矩形(h.rect);
      if (!r) continue;
      const d = 壳.ownerDocument.createElement('div');
      d.className = RECT_CLASS;
      d.dataset.hl = String(h.id);
      /*
       * **带笔记的多一条边，不换颜色**——判据和文字划线那边一字不差
       * （`划线样式()` 里那条下划线）。换成黄的就把用户挑的颜色弄丢了。
       */
      d.style.cssText = [
        'position:absolute',
        `left:${(r.x * 100).toFixed(4)}%`,
        `top:${(r.y * 100).toFixed(4)}%`,
        `width:${(r.w * 100).toFixed(4)}%`,
        `height:${(r.h * 100).toFixed(4)}%`,
        `background:${底色(h.color, palette)}`,
        'border-radius:2px',
        h.note ? 'outline:2px solid currentColor;outline-offset:-2px' : '',
      ].filter(Boolean).join(';');
      壳.appendChild(d);
    }
  }
}

/** 点在哪块框选上。框选是真的有元素，所以不用像文字划线那样拿坐标硬比 */
export function 命中矩形(目标: Element | null, 全部: Highlight[]): Highlight | null {
  const el = 目标?.closest?.('.' + RECT_CLASS) as HTMLElement | null;
  if (!el) return null;
  const id = Number(el.dataset.hl ?? '');
  return 全部.find((h) => h.id === id) ?? null;
}
