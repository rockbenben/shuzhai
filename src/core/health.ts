// 章节切分体检。优先查询文件摘要，旧库和补建期间保留分块明细查询。
//
// 起因：内置规则改好了，而库里的书还是当初扫描时算出来的旧结果——
// 重新解析要用户自己一本本去点，而他根本无从知道哪几本该点。
//
// **判据只用已经存进库的数据**（`chapter.length` 和 `chapter.title`），
// 所以不用读一个字节的正文；真正读文件只发生在用户挑中要重解析的那几本上。
//
// 明细回退必须分块让出事件循环，见 docs/lessons.md「扫描通知点」。

import type { DatabaseSync } from 'node:sqlite';
// **从 chapter.ts 引，不要在这里再写一个 200。** 这个体检全部的意义是
// 「解析器现在会拒绝的切法，库里还留着」——两边的阈值一旦分家，
// 它就会去唠叨解析器已经接受的书，或者漏掉它现在会拒绝的书，而且不报错。
import { MIN_MEDIAN_CHAPTER_BYTES } from './chapter.ts';
import { HEALTH_VERSION } from './chapter-health.ts';

/** 块越小让路越勤、总往返越多 */
const SPLIT_CHECK_CHUNK = 100;


export interface SplitIssue {
  bookId: number;
  title: string;
  chapterCount: number;
  /** 这本书是哪一类问题 */
  kind: 'tiny' | 'repeated';
  /** 说给人听的一句话 */
  detail: string;
}

export interface SuspiciousOptions {
  /** 对照实验强制使用章节明细 */
  fullScan?: boolean;
  /** 注入每块之后的让出动作（测试用它数让路次数）。默认 setImmediate */
  yield?: () => void | Promise<void>;
  /** 一块几本（测试用 1 强制跨块） */
  chunkSize?: number;
}

/**
 * 候选书：有 primary + ok + 未屏蔽文件的。体检的三档过滤全在这一层和 SQL 里：
 *   - `excluded`：用户明确说了不要收的书（库里 759 条）。报出来 = 让他去
 *     重解析一本书架上根本看不到的书。
 *   - `status = 'ok'`：文件已经不在了的书，重解析会把 `missing` 改写成
 *     `parse_failed`，而 `library.repair` 和「需要处理」那一档正是靠
 *     `missing` 认出它们的——**把唯一的信号擦掉了**。
 *   - 一本书理论上可能有两个 is_primary 的文件（几处「提升为主文件」的路径
 *     没有先清掉旧的），所以下面都 `group by b.id`，同一本不会报两遍。
 */
const eligible = "f.is_primary = 1 and f.status = 'ok' and ifnull(f.excluded, 0) = 0";
const tinyCondition = 'chapterCount >= 5 and small * 2 > chapterCount';
const repeatedCondition = 'dups >= 3 and dups * 10 > f.chapter_count';

function eligibleBookIds(db: DatabaseSync): number[] {
  return (db
    .prepare(
      `select b.id as id
         from book b
         join book_file f on f.book_id = b.id
        where ${eligible}
        order by b.id`,
    )
    .all() as Array<{ id: number }>).map((r) => r.id);
}

/** 第 1 类：大半的章只有几十字节（正文里的选项列表被当成了标题） */
function scanTinyChunk(db: DatabaseSync, ids: number[]): Array<{
  bookId: number; title: string; chapterCount: number; small: number;
}> {
  const slots = ids.map(() => '?').join(',');
  return db
    .prepare(
      `select b.id as bookId, b.title, count(*) as chapterCount,
              sum(case when c.length < ? then 1 else 0 end) as small
         from chapter c
         join book_file f on f.id = c.file_id
         join book b on b.id = f.book_id
        where ${eligible}
          and b.id in (${slots})
        group by b.id
       having ${tinyCondition}
        order by small desc`,
    )
    // 阈值参数在 IN 占位符**前面**（按 SQL 文本顺序绑定）
    .all(MIN_MEDIAN_CHAPTER_BYTES, ...ids) as Array<{
      bookId: number; title: string; chapterCount: number; small: number;
    }>;
}

/** 第 2 类：标题行在文件里写了两遍，前一章是几十字节的空壳 */
function scanRepeatedChunk(db: DatabaseSync, ids: number[]): Array<{
  bookId: number; title: string; chapterCount: number; dups: number;
}> {
  const slots = ids.map(() => '?').join(',');
  return db
    .prepare(
      `select b.id as bookId, b.title, f.chapter_count as chapterCount, count(*) as dups
         from chapter c
         join chapter p on p.file_id = c.file_id and p.idx = c.idx - 1
         join book_file f on f.id = c.file_id
         join book b on b.id = f.book_id
        where ${eligible}
          and c.title = p.title and p.length < ?
          and b.id in (${slots})
        group by b.id
       having ${repeatedCondition}
        order by dups desc`,
    )
    .all(MIN_MEDIAN_CHAPTER_BYTES, ...ids) as Array<{
      bookId: number; title: string; chapterCount: number; dups: number;
    }>;
}

/**
 * 切得可疑的书。两类，都是在真实库上撞见之后才写进来的：
 *
 * 1. **`tiny`——大半的章只有几十字节。** 正文里的选项列表、条目清单被当成了
 *    标题。《示例书乙》270 万字切出 1949 章，其中 1489 章短于 200 字节。
 * 2. **`repeated`——标题行写了两遍。** 目录里每个标题出现两次，
 *    点开前一个是二三十字节的空壳。《示例书甲》597 章里 291 处这样。
 * 两条都**只看库里的数据**，不读正文。
 *
 * 明细回退按 chunkSize 分批，批间让出事件循环。
 */
export async function suspiciousSplits(
  db: DatabaseSync,
  opts: SuspiciousOptions = {},
): Promise<SplitIssue[]> {
  if (!opts.fullScan) {
    const result = fromSummary(db);
    if (result) return result;
  }
  return fromChapters(db, opts);
}

type TinyRow = { bookId: number; title: string; chapterCount: number; small: number };
type RepRow = { bookId: number; title: string; chapterCount: number; dups: number };

function fromSummary(db: DatabaseSync): SplitIssue[] | null {
  // 旧只读库不能迁移。多主文件时旧查询的 repeated 分母取自组内文件，交回原 SQL。
  if (!db.prepare("select 1 from sqlite_master where type='table' and name='chapter_health'").get()) return null;
  const rows = db.prepare(`
    with hits as (
    select f.book_id bookId, h.chapter_count chapterCount, h.small_count small,
           h.duplicate_count dups, f.chapter_count stored, count(*) files, h.rule_version version
      from book_file f
      left join chapter_health h on h.file_id = f.id
     where ${eligible}
     group by f.book_id
    having files > 1 or version is not ?
        or (${tinyCondition}) or (${repeatedCondition})
    )
    select hits.*, b.title, (${tinyCondition}) as tiny
      from hits join book b on b.id = hits.bookId order by hits.bookId`).all(HEALTH_VERSION) as Array<TinyRow & RepRow & {
       files: number; version: string | null; stored: number; tiny: number;
     }>;
  const tiny: TinyRow[] = [], repeated: RepRow[] = [];
  for (const row of rows) {
    if (row.files > 1 || row.version !== HEALTH_VERSION) return null;
    if (row.tiny) tiny.push(row);
    else repeated.push({ ...row, chapterCount: row.stored });
  }
  return formatIssues(tiny, repeated);
}

async function fromChapters(
  db: DatabaseSync,
  opts: SuspiciousOptions = {},
): Promise<SplitIssue[]> {
  const wait = opts.yield ?? (() => new Promise<void>((r) => setImmediate(r)));
  const chunkSize = opts.chunkSize ?? SPLIT_CHECK_CHUNK;
  const ids = eligibleBookIds(db);

  const tinyHits: TinyRow[] = [];
  const repRaw: RepRow[] = [];

  for (let i = 0; i < ids.length; i += chunkSize) {
    const part = ids.slice(i, i + chunkSize);
    tinyHits.push(...scanTinyChunk(db, part));
    repRaw.push(...scanRepeatedChunk(db, part));
    // 最后一块之后不用再让：调用方马上就要拿结果
    if (i + chunkSize < ids.length) await wait();
  }

  return formatIssues(tinyHits, repRaw);
}

function formatIssues(tinyHits: TinyRow[], repRaw: RepRow[]): SplitIssue[] {
  // 同一本书两类都中时只报前一类：**报两条只会让人以为有两个问题**，
  // 重新解析一次就都处理了。必须用**全部分块**收齐后的 tiny 集合去重——
  // 按块边收边去的话，后一块才中 tiny 的书会带着前一块收到的 repeated 漏过来
  const tinyIds = new Set(tinyHits.map((r) => r.bookId));
  const repHits = repRaw.filter((r) => !tinyIds.has(r.bookId));

  // 界面只展开前 4 本，**最严重的排前面**（原一条查询里的 order by）：
  // 分块只切执行方式，不切呈现顺序
  tinyHits.sort((a, b) => b.small - a.small);
  repHits.sort((a, b) => b.dups - a.dups);

  const out: SplitIssue[] = [
    ...tinyHits.map((r) => ({
      bookId: r.bookId,
      title: r.title,
      chapterCount: r.chapterCount,
      kind: 'tiny' as const,
      detail: `${r.chapterCount} 章里有 ${r.small} 章不到 ${MIN_MEDIAN_CHAPTER_BYTES} 字节——多半是把正文里的列表当成了标题`,
    })),
    ...repHits.map((r) => ({
      bookId: r.bookId,
      title: r.title,
      chapterCount: r.chapterCount,
      kind: 'repeated' as const,
      detail: `有 ${r.dups} 处标题重复了一遍——目录里同一个标题出现两次，点开前一个是空的`,
    })),
  ];

  /*
   * 门槛除了绝对条数还要看**占比**（在 SQL 的 having 里）：一本 5000 章的书里
   * 3 处同名短章（番外、「（一）（二）」这种碎片、三部曲合成一个文件）是正常的，
   * 和那本 597 章的书里 291 处不是一回事。10% 是照着那个形状定的。
   */
  return out;
}
