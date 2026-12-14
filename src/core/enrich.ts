// 补全书籍元数据：官网地址、封面、分类、标签（用户需求，spec §3.1 / §4 的延伸）。
//
// **这个模块不负责「去哪儿找」，只负责「找到之后怎么落库」。** 原因是实测出来的：
// 起点返回 202 空响应、豆瓣搜索接口 403、番茄是前端渲染——主流站点都挡普通 HTTP
// 请求，而绕反爬不做（spec §14 本来也写着不做书源爬取聚合）。
//
// 所以数据来源是**可插拔**的，和 spec §4 的更新检测同一个路子：
//   1. 用户自己配一个能用的站点（搜索 URL + 提取正则）
//   2. 或者由 Claude 走 §13 的维护接口把结果写回来——它有浏览器，
//      能搜到人能搜到的东西，这正是那个接口存在的意义
//
// **匹配一律要求书名和作者都完全一致**（用户明确要求）。宁可漏也不能错：
// 张冠李戴地贴上封面和标签，用户很难发现，而发现时已经不知道哪些是错的。

import { writeFile, mkdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { addLink } from './links.ts';
import { tagBooks } from './library.ts';
import { coverDir, collectCoverBytes } from './cover.ts';
import { Readable } from 'node:stream';
import { BROWSER_UA, imageHeaders } from './user-agent.ts';
import { enrichRuleOf, mayEnrich } from './book-fields.ts';
// **只取类型**（编译期擦掉）——`site-adapters.ts` 在运行时要引本文件，
// 反过来再引它就成了环。连载状态这个类型住那边（它认页面），判据住这边（它管落库）。
import type { SerialState } from './site-adapters.ts';

export interface Candidate {
  /** 对面站点上的书名，必须和本地完全一致才算匹配 */
  title: string;
  /** 对面站点上的作者，必须和本地完全一致才算匹配 */
  author: string | null;
  /** 书的官方页面 */
  url?: string;
  coverUrl?: string;
  category?: string;
  tags?: string[];
  intro?: string;
  /**
   * 连载状态。**页面上明写的才算数**——绝不从书名里猜「完本」
   * （猜的翻车率极高，番茄那站就因为这个明确不提供）。
   */
  serialStatus?: SerialState;
  /** 数据来自哪个站，记进 source_site */
  site?: string;
}

/**
 * 把连载状态从 `unknown` 补成页面上明写的状态。
 *
 * **只补 unknown**：ongoing/finished/abandoned 都是用户（或之前一轮）标过的，
 * 覆盖它等于毁用户数据——同本文件「只补空缺」一条判据。
 *
 * ⚠️ **判据住在这边**（这个模块只管「找到之后怎么落库」），
 * `site-adapters.ts` 从这里转出去一份——**同一件事两份实现必然分叉**。
 */
export function applySerialIfUnknown(db: DatabaseSync, bookId: number, serial: SerialState): boolean {
  const row = db.prepare('select serial_status from book where id = ?').get(bookId) as
    | { serial_status: string }
    | undefined;
  if (!row || row.serial_status !== 'unknown') return false;
  db.prepare('update book set serial_status = ? where id = ?').run(serial, bookId);
  return true;
}

/**
 * 归一化后再比。
 *
 * 只做**不改变身份**的归一：去首尾空白、全角转半角、去掉书名号。
 * 不做繁简转换也不做模糊匹配——「某书」和「某书之续集」
 * 是两本书，放宽一点就会张冠李戴。
 */
export function normalizeForMatch(s: string | null | undefined): string {
  if (!s) return '';
  return s
    .replace(/[《》〈〉「」『』【】]/g, '')
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase();
}

export interface MatchResult {
  matched: boolean;
  reason?: string;
}

/** 书名和作者都要完全一致。作者本地为空时**不算匹配**——那等于只靠书名认，太松 */
export function isExactMatch(
  local: { title: string; author: string | null },
  candidate: Candidate,
): MatchResult {
  if (normalizeForMatch(local.title) !== normalizeForMatch(candidate.title)) {
    return { matched: false, reason: `书名不一致：本地「${local.title}」对面「${candidate.title}」` };
  }
  if (!local.author) return { matched: false, reason: '本地没有作者，只靠书名认太容易张冠李戴' };
  if (normalizeForMatch(local.author) !== normalizeForMatch(candidate.author)) {
    return {
      matched: false,
      reason: `作者不一致：本地「${local.author}」对面「${candidate.author ?? '（无）'}」`,
    };
  }
  return { matched: true };
}

/**
 * 合并详情页候选和搜索候选：**详情页字段优先**，详情页没给的用搜索候选兜底
 * （典型是封面——搜索结果页有缩略图，详情页的 og:image 偶尔缺或是占位图）。
 * url 用详情页自己的地址，没有才退回搜索候选的。tags 拼接去重、保详情页顺序。
 */
export function mergeCandidates(detail: Candidate, search: Candidate): Candidate {
  const tags = [...(detail.tags ?? []), ...(search.tags ?? [])].filter(
    (t, i, arr) => arr.indexOf(t) === i,
  );
  return {
    title: detail.title || search.title,
    author: detail.author ?? search.author,
    intro: detail.intro ?? search.intro,
    category: detail.category ?? search.category,
    tags: tags.length ? tags : undefined,
    serialStatus: detail.serialStatus ?? search.serialStatus,
    site: detail.site ?? search.site,
    coverUrl: detail.coverUrl ?? search.coverUrl,
    url: detail.url ?? search.url,
  };
}

/**
 * 就是全局 `fetch` 本身，起个名字方便在参数上写。
 *
 * **`webdav.ts` 原来也导出了一个一模一样的 `FetchLike`**——同一个内置类型的两个别名，
 * 没有任何东西靠它们保持一致，但名字撞车会让人以为它们是同一个约定。
 * 那边现在直接写 `typeof globalThis.fetch`：给内置类型起的别名不值得跨模块共享。
 */
export type FetchLike = typeof globalThis.fetch;

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

const MAX_REMOTE_COVER_BYTES = 5 * 1024 * 1024;

/** 已知的默认/占位封面路径特征（见 validateCoverBytes） */
const COVER_PLACEHOLDER_MARKERS = ['default_book', 'book-default', 'default-cover', 'default_cover', 'no-cover', 'placeholder'];

/**
 * 下载回来的字节到底是不是一张能用的封面。三条，都是兜底
 * （主防线是提取时取 data-original 而不是 src）：
 *   1. URL 不含已知占位图路径；2. 大小 2KB–5MB；3. 文件头是真图片格式。
 */
export function validateCoverBytes(
  buf: Uint8Array,
  url: string,
): { ok: true } | { ok: false; reason: string } {
  // 站点的默认封面（不只是懒加载占位图）：豆瓣没有封面的书给的是
  // asset.doubanio.com/cuphead/book-static/pics/book-default-lpic.gif——
  // 文件头合法、体积也过 2KB，只靠字节校验拦不住，存下去就是一张灰底占位图。
  const lowerUrl = url.toLowerCase();
  if (COVER_PLACEHOLDER_MARKERS.some((m) => lowerUrl.includes(m))) {
    return { ok: false, reason: '这是站点的默认/占位封面' };
  }
  if (buf.length < 2048) return { ok: false, reason: `只有 ${buf.length} 字节，不像封面` };
  if (buf.length > MAX_REMOTE_COVER_BYTES) return { ok: false, reason: '超过 5MB，不像封面' };
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp =
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
  const isGif = buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38;
  if (!isJpeg && !isPng && !isWebp && !isGif) {
    return { ok: false, reason: '文件头不是图片格式（多半拿回了一页 HTML）' };
  }
  return { ok: true };
}

/**
 * 把远端封面下下来存进 userData。
 * **按 Content-Type 定扩展名**，不信 URL 里的后缀——很多站点的封面地址没有后缀，
 * 或者后缀和真实格式对不上。
 *
 * `referer` 不是可选的礼貌头：**豆瓣图床没有它直接回 HTTP 418**，正文是一张
 * 14 字节的 JPEG——`res.ok` 为 false，封面被当作下载失败跳过，而这本书照样记 ok
 * （地址和简介都补上了），于是队列再也不会回来。真实库上 620 本豆瓣书**一本封面都没有**，
 * 就是这么静默成立的。UA 同理，图床也在看。
 */
export async function downloadCover(
  userDataDir: string,
  bookId: number,
  url: string,
  opts: { fetchImpl?: FetchLike; referer?: string } = {},
): Promise<string> {
  const f = opts.fetchImpl ?? globalThis.fetch;
  const res = await f(url, {
    headers: imageHeaders(opts.referer),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`封面下载失败：HTTP ${res.status}`);

  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/')) throw new Error(`这个地址返回的不是图片（${type || '未知类型'}）`);

  const declaredSize = Number(res.headers.get('content-length'));
  if (declaredSize > MAX_REMOTE_COVER_BYTES) {
    await res.body?.cancel();
    throw new Error('封面过大，上限 5MB');
  }
  if (!res.body) throw new Error('封面响应没有内容');
  const buf = await collectCoverBytes(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), MAX_REMOTE_COVER_BYTES);
  // 校验在写盘之前：占位图、HTML 错误页、超大文件都在这儿拦住
  // （数值上限已包含在校验里，取代原来单独的 MAX_COVER_BYTES 判断）
  const v = validateCoverBytes(buf, url);
  if (!v.ok) throw new Error(`封面不可用：${v.reason}`);

  const ext = MIME_EXT[type] ?? extname(new URL(url).pathname) ?? '.jpg';
  const dir = coverDir(userDataDir);
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${bookId}-${Date.now()}${ext}`);
  await writeFile(target, buf);
  return target;
}

/** 从候选的书页地址取一个 Referer（只取 origin）；取不出就不带，别造一个假的 */
function pageOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return `${u.origin}/`;
  } catch {
    return undefined;
  }
}

export interface EnrichResult {
  bookId: number;
  applied: string[];
  skipped: string[];
}

/**
 * 把一条候选应用到本地这本书上。
 *
 * **只补空缺，不覆盖用户填过的东西**：作者、简介如果本地已经有内容，就不动它——
 * 用户手工改过的元数据比抓来的可信（书名是书的身份，补全根本不写）。每个字段
 * 写不写、在什么条件下写，按 `core/book-fields.ts` 那张字段归属表来（**唯一出处**，
 * 界面上的说明也从那儿生成）。
 * 尤其是**简介：只有空着才补**——非空的可能是用户自己写的，改掉还看不出来。
 *
 * 默认走**搜索匹配**：候选是「按书名搜出来的」，所以书名+作者都得精确一致
 * （isExactMatch）才肯落库，宁可漏也不能张冠李戴。
 *
 * `trustIdentity` 走**用户亲手粘的详情页**：身份由那个链接负责（本地可能连作者
 * 都没有，精确匹配那道门会把最需要它的情况挡在外面），所以跳过 isExactMatch。
 * 「只补空缺」照样兜着——对面书名和本地对不上也只是在预览里给个警告，不拦。
 */
export async function applyCandidate(
  db: DatabaseSync,
  userDataDir: string,
  bookId: number,
  candidate: Candidate,
  opts: { fetchImpl?: FetchLike; overwriteCover?: boolean; trustIdentity?: boolean } = {},
): Promise<EnrichResult> {
  const local = db.prepare('select id, title, author, intro, cover_path, category_id, source_site from book where id = ?').get(bookId) as
    | { id: number; title: string; author: string | null; intro: string | null; cover_path: string | null; category_id: number | null; source_site: string | null }
    | undefined;
  if (!local) throw new Error('没有这本书（记录可能已被合并或删除）');

  // 详情页路径身份由用户粘的链接负责，跳过书名+作者精确匹配；搜索路径仍必须过这道门
  if (!opts.trustIdentity) {
    const m = isExactMatch(local, candidate);
    if (!m.matched) throw new Error(m.reason ?? '不匹配');
  }

  const applied: string[] = [];
  const skipped: string[] = [];

  /*
   * 写不写、什么条件下写，全部按 `core/book-fields.ts` 的 `enrich` 那一列来。
   * **非空一律不动**：本地那个值可能是用户手写的，覆盖了看不出来，重扫也恢复不了。
   */
  if (candidate.author) {
    if (!mayEnrich(enrichRuleOf('author'), { present: !!local.author })) skipped.push('作者（本地已有，不覆盖）');
    else {
      db.prepare('update book set author = ? where id = ?').run(candidate.author.trim().slice(0, 100), bookId);
      applied.push('作者');
    }
  }

  if (candidate.intro) {
    // **简介：只有空着才补。** 非空的可能是用户自己写的（用户要求，2026-12）
    if (!mayEnrich(enrichRuleOf('intro'), { present: !!local.intro })) skipped.push('简介（本地已有，不覆盖）');
    else {
      db.prepare('update book set intro = ? where id = ?').run(candidate.intro.slice(0, 4000), bookId);
      applied.push('简介');
    }
  }

  if (candidate.serialStatus) {
    /*
     * **连载状态：只补 unknown。**
     *
     * 本地标过的一律不碰——`ongoing`/`finished`/`abandoned` 都是用户或之前
     * 一轮标过的，覆盖它等于毁用户数据（同本文件「只补空缺」一条判据）。
     * 判据本身在 `applySerialIfUnknown`（`site-adapters.ts` 从这里转出去一份）。
     */
    if (applySerialIfUnknown(db, bookId, candidate.serialStatus)) applied.push('连载状态');
    else skipped.push('连载状态（本地已标过，不覆盖）');
  }

  if (candidate.site) {
    if (!mayEnrich(enrichRuleOf('source_site'), { present: !!local.source_site })) skipped.push('来源站点（本地已有，不覆盖）');
    else {
      db.prepare('update book set source_site = ? where id = ?').run(candidate.site, bookId);
      applied.push('来源站点');
    }
  }

  if (candidate.url) {
    try {
      // 不强制 isPrimary：这本书已经有主地址的话（多半是用户自己填的），不该被
      // 一条候选悄悄覆盖——那是这本书的元数据，重扫恢复不了。addLink 自己会处理
      // 「这是这本书第一条地址」的情况并自动设为主，所以新书照样有主地址可用
      addLink(db, bookId, candidate.url, { note: '官方页面' });
      applied.push('官网地址');
    } catch (e) {
      skipped.push(`官网地址（${e instanceof Error ? e.message : String(e)}）`);
    }
  }

  if (candidate.category) {
    if (!mayEnrich(enrichRuleOf('category'), { present: local.category_id !== null })) {
      skipped.push('分类（本地已有，不覆盖）');
    } else {
      db.prepare('insert or ignore into category(name) values(?)').run(candidate.category);
      const cat = db.prepare('select id from category where name = ?').get(candidate.category) as
        | { id: number }
        | undefined;
      if (cat) {
        db.prepare('update book set category_id = ? where id = ?').run(cat.id, bookId);
        applied.push(`分类「${candidate.category}」`);
      }
    }
  }

  if (candidate.tags?.length) {
    /*
     * 标签是**集合**：本地一个标签都没有时才补。已有就别动——可能是用户的，也可能是
     * 上一轮抓来的；用户删掉某个官网标签之后，下一轮补全不该又把它加回去。
     */
    const tagCount = (db.prepare('select count(*) as n from book_tag where book_id = ?').get(bookId) as { n: number }).n;
    if (!mayEnrich(enrichRuleOf('tags'), { emptyCollection: tagCount === 0 })) {
      skipped.push('标签（本地已有，不覆盖）');
    } else {
      const clean = candidate.tags.map((t) => t.trim()).filter((t) => t && t.length <= 20).slice(0, 12);
      if (clean.length) {
        tagBooks(db, [bookId], clean);
        applied.push(`标签 ${clean.length} 个`);
      }
    }
  }

  if (candidate.coverUrl) {
    // `overwriteCover` 是外部接口明说要换的，绕开「只补空缺」；其余情况按表的 fill-empty
    const canWriteCover = opts.overwriteCover
      || mayEnrich(enrichRuleOf('cover'), { present: !!local.cover_path });
    if (!canWriteCover) {
      skipped.push('封面（本地已有）');
    } else {
      try {
        // 图床看 Referer：豆瓣没有它直接回 418。候选那一页就是这张图的来源。
        const path = await downloadCover(userDataDir, bookId, candidate.coverUrl, {
          ...opts,
          referer: pageOrigin(candidate.url),
        });
        db.prepare('update book set cover_path = ? where id = ?').run(path, bookId);
        applied.push('封面');
      } catch (e) {
        skipped.push(`封面（${e instanceof Error ? e.message : String(e)}）`);
      }
    }
  }

  db.prepare("update book set updated_at = datetime('now') where id = ?").run(bookId);
  return { bookId, applied, skipped };
}

// ── 可插拔的抓取源 ──────────────────────────────────────────────────

export interface SourceConfig {
  name: string;
  /** 搜索地址，`{q}` 会被替换成 URL 编码后的书名 */
  searchUrl: string;
  /** 从搜索结果页提取候选。每条至少要能取到 title 和 author */
  itemPattern: string;
  titleGroup: number;
  authorGroup: number;
  urlGroup?: number;
  coverGroup?: number;
  /** 请求间隔，同域名串行 */
  gapMs?: number;
}

/**
 * 用一个配置好的站点搜候选。
 *
 * **不内置主流站点的配置**：起点需要隐藏 BrowserWindow 提取、豆瓣需要解析 `window.__DATA__`
 * ——各有各的拿法，这些专属逻辑走 `src/main/cover-fetcher.ts` 和 `src/core/cover-source.ts`
 * 的专门路径，不适合塞进通用的正则配置。
 * 这个函数的用途是让用户自配一个能访问的站点，或走 §13 接口让 Claude 用浏览器去查。
 */
export async function searchSource(
  cfg: SourceConfig,
  title: string,
  opts: { fetchImpl?: FetchLike; ua?: string } = {},
): Promise<Candidate[]> {
  const f = opts.fetchImpl ?? globalThis.fetch;
  const url = cfg.searchUrl.replace('{q}', encodeURIComponent(title));

  const res = await f(url, {
    headers: {
      'user-agent': opts.ua ?? BROWSER_UA,
      'accept-language': 'zh-CN,zh;q=0.9',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`搜索失败：HTTP ${res.status}`);

  const html = await res.text();
  let re: RegExp;
  try {
    re = new RegExp(cfg.itemPattern, 'gs');
  } catch (e) {
    throw new Error(`提取规则的正则无效：${e instanceof Error ? e.message : String(e)}`);
  }

  const out: Candidate[] = [];
  for (const m of html.matchAll(re)) {
    const title2 = m[cfg.titleGroup]?.trim();
    if (!title2) continue;
    out.push({
      title: title2,
      author: m[cfg.authorGroup]?.trim() ?? null,
      url: cfg.urlGroup ? m[cfg.urlGroup]?.trim() : undefined,
      coverUrl: cfg.coverGroup ? m[cfg.coverGroup]?.trim() : undefined,
      site: cfg.name,
    });
    if (out.length >= 20) break;
  }
  return out;
}
