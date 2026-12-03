/**
 * 占位封面（「书斋丛书」装帧系统）的配色与横排排版几何计算。
 *
 * **为什么单独一个 `.ts` 模块**：`Cover.tsx` 是 JSX，`node --test` 的原生剥类型不认它，
 * 所以装帧的色彩对比、字号单调性、不溢出、无孤行等判据全部收在这里，
 * 由 `cover-art.test.ts` 用单测钉死。
 */

export interface CoverCloth {
  id: string;
  name: string;
  bg: string;
  ink: string;
  line: string;
  accent: string;
}

/**
 * **六匹深色书衣（360 能被 6 整除，取模不引入偏斜）。**
 *
 * 收敛到同一明度区间的低饱和布面色（磁青、蟹壳青、松烟绿、茶褐、赭石、绛紫），
 * 配唯一一套横排左对齐丛书骨架，既保持书架整体的沉静秩序，又不与真封面抢戏。
 */
export const 书衣列表: CoverCloth[] = [
  {
    id: 'ciqing',
    name: '磁青',
    bg: '#25374c',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.28)',
    accent: '#cfa96e',
  },
  {
    id: 'xieke',
    name: '蟹壳青',
    bg: '#264a47',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.28)',
    accent: '#cfa96e',
  },
  {
    id: 'songlv',
    name: '松烟绿',
    bg: '#314b38',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.28)',
    accent: '#cfa96e',
  },
  {
    id: 'chahe',
    name: '茶褐',
    bg: '#51482c',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.28)',
    accent: '#dec696',
  },
  {
    id: 'zheshi',
    name: '赭石',
    bg: '#6b402c',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.28)',
    accent: '#e3c79d',
  },
  {
    id: 'jiangzi',
    name: '绛紫',
    bg: '#63292d',
    ink: '#f3ebd9',
    line: 'rgba(243, 235, 217, 0.28)',
    accent: '#ddb987',
  },
];

export const 书衣 = 书衣列表.map((c) => c.bg);

export interface StyleGeometry {
  usableW: number;
  usableH: number;
  maxSize: number;
  minSize: number;
  lineFactor: number;
  charFactor: number;
}

/**
 * 统一横排丛书版式在 `cqw` 坐标系下的排版盒尺寸（封面宽 100cqw，高 140cqw）。
 * 标题左对齐于书脊右侧版心，下方留白给书衣质感与细线。
 */
export const 版式参数: StyleGeometry = {
  usableW: 72,
  usableH: 76,
  maxSize: 17.5,
  minSize: 9,
  lineFactor: 1.38,
  charFactor: 1.06,
};

function 主哈希(title: string): number {
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.codePointAt(0)!) % 360;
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

/** 统一横排丛书版式下（按最小字号算）最多容纳多少个汉字，超出由调用方提前加省略号。 */
export function 最多字数(): number {
  const g = 版式参数;
  const perRow = Math.floor(g.usableW / (g.charFactor * g.minSize));
  const maxRows = Math.floor(g.usableH / (g.lineFactor * g.minSize));
  return Math.max(1, perRow * maxRows);
}

/** 按有效字数从大到小试探字号（单位 `cqw`），保证严格单调且永不溢出。 */
export function 版式字号(count: number): number {
  const g = 版式参数;
  const n = Math.min(最多字数(), Math.max(1, count));
  for (let s = g.maxSize; s >= g.minSize; s -= 0.5) {
    const perRow = Math.floor(g.usableW / (g.charFactor * s));
    if (perRow < 1) continue;
    if (g.lineFactor * Math.ceil(n / perRow) * s <= g.usableH + 1e-9) return s;
  }
  return g.minSize;
}

/** 截断超过最大容量的书名并补省略号，不依赖 CSS 溢出裁剪。 */
export function 封面文字(title: string): string {
  const chars = [...title];
  const limit = 最多字数();
  return chars.length <= limit ? title : chars.slice(0, limit - 1).join('') + '…';
}

/**
 * 将纯汉字字符串按每段上限 `cap` 均匀拆成若干行，前面略长、后面略短，
 * 确保总长度 >= 2 时末行至少有 2 个字，不甩出单字孤行。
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
  fontSize: number;
  lines: string[] | null;
  text: string;
}

/** 计算一本书最终渲染所需的完整装帧方案。 */
export function 封面装帧(title: string): CoverArtLayout {
  const cloth = 选书衣(title);
  const g = 版式参数;
  const text = 封面文字(title);
  if (/[A-Za-z0-9]/.test(title)) {
    const fontSize = 版式字号(有效字数(text));
    return { cloth, fontSize, lines: null, text };
  }
  const n = [...text].length;
  const fontSize = 版式字号(n);
  const cap = Math.max(1, Math.floor(g.usableW / (g.charFactor * fontSize)));
  const lines = 匀分段(text, cap);
  return { cloth, fontSize, lines, text };
}
