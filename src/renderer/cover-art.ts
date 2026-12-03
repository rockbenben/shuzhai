/**
 * 占位封面（「书斋丛书」装帧系统）的配色、版式选择与排版几何计算。
 *
 * **为什么单独一个 `.ts` 模块**：`Cover.tsx` 是 JSX，`node --test` 的原生剥类型不认它，
 * 所以装帧的色彩对比、字号单调性、不溢出、无孤列/孤行等判据全部收在这里，
 * 由 `cover-art.test.ts` 用单测钉死。
 */

export type CoverStyle = 'slip' | 'frame' | 'band' | 'press';

export interface CoverCloth {
  id: string;
  name: string;
  bg: string;
  ink: string;
  line: string;
  accent: string;
  band: string;
  light: boolean;
}

/**
 * **八匹书衣（六深二浅，360 能被 8 整除，取模不引入偏斜）。**
 *
 * 在六匹深色古籍布面（磁青、蟹壳青、松烟绿、茶褐、赭石、绛紫）的基础上，
 * 增设两款浅色宣纸本（素宣、竹月），既保持书架整体的沉静与一致性，
 * 又打破整墙深色块带来的沉闷感。
 */
export const 书衣列表: CoverCloth[] = [
  {
    id: 'ciqing',
    name: '磁青',
    bg: '#25374c',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.34)',
    accent: '#cfa96e',
    band: '#25374c',
    light: false,
  },
  {
    id: 'xieke',
    name: '蟹壳青',
    bg: '#264a47',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.34)',
    accent: '#cfa96e',
    band: '#264a47',
    light: false,
  },
  {
    id: 'songlv',
    name: '松烟绿',
    bg: '#314b38',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.34)',
    accent: '#cfa96e',
    band: '#314b38',
    light: false,
  },
  {
    id: 'chahe',
    name: '茶褐',
    bg: '#51482c',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.34)',
    accent: '#dec696',
    band: '#51482c',
    light: false,
  },
  {
    id: 'zheshi',
    name: '赭石',
    bg: '#6b402c',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.34)',
    accent: '#e3c79d',
    band: '#6b402c',
    light: false,
  },
  {
    id: 'jiangzi',
    name: '绛紫',
    bg: '#63292d',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.34)',
    accent: '#ddb987',
    band: '#63292d',
    light: false,
  },
  {
    id: 'suxuan',
    name: '素宣',
    bg: '#e7decb',
    ink: '#241f1a',
    line: 'rgba(36, 31, 26, 0.28)',
    accent: '#9c3a30',
    band: '#63292d',
    light: true,
  },
  {
    id: 'zhuyue',
    name: '竹月',
    bg: '#dae2da',
    ink: '#241f1a',
    line: 'rgba(36, 31, 26, 0.28)',
    accent: '#345245',
    band: '#264a47',
    light: true,
  },
];

export const 书衣 = 书衣列表.map((c) => c.bg);
export const 签纸底 = '#f4eee1';
export const 签纸墨 = '#241f1a';
export const 深腰纸墨 = '#f3ebd9';

interface StyleGeometry {
  vertical: boolean;
  usableW: number;
  usableH: number;
  maxSize: number;
  minSize: number;
  lineFactor: number;
  charFactor: number;
}

/**
 * 四种装帧版式在 `cqw` 坐标系下的排版盒尺寸（封面宽 100cqw，高 140cqw）。
 * - `slip`: 古籍帖签（竖排，居中于宣纸签条内）
 * - `frame`: 线框典藏（竖排，居中于双线框内）
 * - `band`: 中腰书封（横排，居中于横贯封面的纸带内）
 * - `press`: 现代印本（横排，左对齐于书脊右侧版心）
 */
export const 版式参数: Record<CoverStyle, StyleGeometry> = {
  slip: { vertical: true, usableW: 54, usableH: 86, maxSize: 20, minSize: 10, lineFactor: 1.26, charFactor: 1 },
  frame: { vertical: true, usableW: 66, usableH: 94, maxSize: 21, minSize: 9.5, lineFactor: 1.26, charFactor: 1 },
  band: { vertical: false, usableW: 72, usableH: 52, maxSize: 16.5, minSize: 9, lineFactor: 1.34, charFactor: 1.06 },
  press: { vertical: false, usableW: 72, usableH: 76, maxSize: 17.5, minSize: 9, lineFactor: 1.36, charFactor: 1.06 },
};

function 主哈希(title: string): number {
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}

function 次哈希(title: string): number {
  let h = 0;
  for (const ch of title) h = (h * 131 + ch.codePointAt(0)! + 7) % 360;
  return h;
}

/** 根据书名决定落到哪一匹书衣，保证同一本书永远同一色。 */
export function 选书衣(title: string): CoverCloth {
  return 书衣列表[主哈希(title) % 书衣列表.length];
}

/** 仅返回背景色字符串（`build/brand/social-card.html` 与历史对照使用）。 */
export function 书衣色(title: string): string {
  return 选书衣(title).bg;
}

/**
 * 根据书名特征（是否含拉丁/数字、长度）与书衣明暗，确定性地选出最适配的装帧版式。
 *
 * - 含拉丁字母或数字的书名只走横排（`band` / `press`），彻底避开竖排旋转字宽不可控的问题；
 *   超长拉丁/数字书名若超出 `band` 容量则落入 `press`，确保 29 字内永不截断。
 * - 浅色宣纸本（`light: true`）不贴白色签条（`slip`），免得浅纸叠浅纸缺少层次。
 * - 长书名（> 18 字）只走版心更大的 `frame` / `press`。
 */
export function 选版式(title: string, cloth: CoverCloth): CoverStyle {
  const h2 = 次哈希(title);
  const len = [...title].length;
  if (/[A-Za-z0-9]/.test(title)) {
    if (len > 最多字数('band')) return 'press';
    return h2 % 2 === 0 ? 'band' : 'press';
  }
  if (len <= 10) {
    if (!cloth.light) {
      const r = h2 % 10;
      return r < 3 ? 'slip' : r < 6 ? 'frame' : r < 8 ? 'band' : 'press';
    }
    const styles: CoverStyle[] = ['frame', 'band', 'press'];
    return styles[h2 % 3];
  }
  if (len <= 18) {
    const r = h2 % 4;
    return r < 2 ? 'frame' : r === 2 ? 'band' : 'press';
  }
  return h2 % 2 === 0 ? 'frame' : 'press';
}

/** 指定版式下（按最小字号算）最多容纳多少个汉字，超出由调用方提前加省略号。 */
export function 最多字数(style: CoverStyle = 'frame'): number {
  const g = 版式参数[style];
  if (g.vertical) {
    const perCol = Math.floor(g.usableH / g.minSize);
    const maxCols = Math.floor(g.usableW / (g.lineFactor * g.minSize));
    return Math.max(1, perCol * maxCols);
  }
  const perRow = Math.floor(g.usableW / (g.charFactor * g.minSize));
  const maxRows = Math.floor(g.usableH / (g.lineFactor * g.minSize));
  return Math.max(1, perRow * maxRows);
}

/** 在指定版式下按有效字数从大到小试探字号（单位 `cqw`），保证严格单调且永不溢出。 */
export function 版式字号(style: CoverStyle, count: number): number {
  const g = 版式参数[style];
  const n = Math.min(最多字数(style), Math.max(1, count));
  for (let s = g.maxSize; s >= g.minSize; s -= 0.5) {
    if (g.vertical) {
      const perCol = Math.floor(g.usableH / s);
      if (perCol < 1) continue;
      if (g.lineFactor * Math.ceil(n / perCol) * s <= g.usableW + 1e-9) return s;
    } else {
      const perRow = Math.floor(g.usableW / (g.charFactor * s));
      if (perRow < 1) continue;
      if (g.lineFactor * Math.ceil(n / perRow) * s <= g.usableH + 1e-9) return s;
    }
  }
  return g.minSize;
}

/** 按指定版式的最大字数截断过长书名并补省略号，不依赖 CSS 溢出裁剪。 */
export function 封面文字(title: string, style: CoverStyle = 'frame'): string {
  const chars = [...title];
  const limit = 最多字数(style);
  return chars.length <= limit ? title : chars.slice(0, limit - 1).join('') + '…';
}

/**
 * 将纯汉字字符串按每段上限 `cap` 均匀拆成若干列/行，前面略长、后面略短，
 * 确保总长度 >= 2 时末段至少有 2 个字，不甩出单字孤列/孤行。
 */
export function 匀分段(text: string, cap: number): string[] {
  const chars = [...text];
  const n = chars.length;
  if (!n) return [];
  const c = Math.max(1, cap);
  const k = Math.ceil(n / c);
  const base = Math.floor(n / k);
  const rem = n - base * k;
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < k; i++) {
    const take = base + (i < rem ? 1 : 0);
    out.push(chars.slice(start, start + take).join(''));
    start += take;
  }
  return out;
}

/** 计算含 ASCII 文本的保守等效字数，用于浏览器自然断行时的字号估算。 */
function 有效字数(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[ -~]/.test(ch) ? 0.65 : 1;
  }
  // 留 1 字宽余量兜住英文按词换行产生的空隙
  return Math.max(1, Math.ceil(units) + 1);
}

export interface CoverArtLayout {
  cloth: CoverCloth;
  style: CoverStyle;
  vertical: boolean;
  fontSize: number;
  lines: string[] | null;
  text: string;
}

/** 计算一本书最终渲染所需的完整装帧方案。 */
export function 封面装帧(title: string): CoverArtLayout {
  const cloth = 选书衣(title);
  const style = 选版式(title, cloth);
  const g = 版式参数[style];
  const text = 封面文字(title, style);
  const hasLatinOrDigit = /[A-Za-z0-9]/.test(title);
  if (hasLatinOrDigit) {
    const fontSize = 版式字号(style, 有效字数(text));
    return { cloth, style, vertical: false, fontSize, lines: null, text };
  }
  const n = [...text].length;
  const fontSize = 版式字号(style, n);
  const cap = g.vertical
    ? Math.max(1, Math.floor(g.usableH / fontSize))
    : Math.max(1, Math.floor(g.usableW / (g.charFactor * fontSize)));
  const lines = 匀分段(text, cap);
  return { cloth, style, vertical: g.vertical, fontSize, lines, text };
}
