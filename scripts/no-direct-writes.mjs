/**
 * **「这几列有唯一的写入者」——把 AGENTS.md 那条「绝不直接写」变成能跑的判据。**
 *
 * AGENTS.md「你（AI 工具）怎么连到数据」那节写着：
 *
 *   > **绝不直接写这几处**：`book_file.path`、`content_hash`、`chapter` 表、FTS 索引。
 *   > 前两个写了会让记录和磁盘对不上，后两个是派生数据、下次解析就被覆盖。
 *
 * ⚠️ **这条以前只有一句话守着，而它是四条里最容易破的**：
 * 直接 `update book_file set path = ...` 一句 SQL，谁也不会报错、谁也不会让测试变红，
 * 而后果是「记录和磁盘对不上」——**扫描时那本书会被判成「文件不见了」，
 * 推进侧栏「需要处理」那一档**。
 *
 * ── 这条尺子量的是什么 ────────────────────────────────────
 *
 * **不是「谁写了」，是「谁有资格写」。** 这几处各自有一个主人：
 *
 *   - `scan.ts`  —— 扫描器。它认得文件，`path` / `content_hash` / `chapter` 都归它
 *   - `rename.ts` —— 改名。写盘成功之后把库里的 `path` 跟上
 *   - `rpc.ts`   —— 追更（`book.refresh`）。走的是 `parseAndStore` 那条正路，
 *                   只是把 `size` / `mtime` / `content_hash` 跟上
 *   - `db.ts`    —— 迁移与触发器。删书时清全文索引
 *   - `search.ts` —— 全文索引器。建索引、清索引
 *
 * **别的地方碰这几处，一律报出来。** 新增写入点必须显式登记到下面的表里，
 * 登记本身就是一次「我知道我在写什么」的表态。
 *
 * ⚠️ **为什么只扫字符串、不扫源码**：SQL 全在字符串里（`db.prepare('…')`），
 * 而源码里还有大量**提到这些 SQL 的注释和文档**——`search.ts` 顶上那段就写着
 * 「`delete from chapter_fts`——给第二本书建索引会把第一本的悄悄删掉」。
 * 扫源码会把**解释它的那句话**当成一次写入（这个仓库记过同一个形状：
 * 「尺子会扫到自己」）。只扫字符串，注释里的字一律不算。
 *
 * ⚠️ **判据的粒度是「文件 + 目标」**，不是「文件」。同一个文件里新加一个
 * 写入点不会被这条尺子抓到——那是刻意的取舍：粒度再细就得逐行登记，
 * 而登记表一长就没人维护了。**真正的兜底是铁律 3 那几条测试**
 * （备份要带 `outline.<bookId>` / `viewer.<bookId>` 那一族）。
 *
 * 跑法：`node scripts/no-direct-writes.mjs`（在 `lint:ui` 里）
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ROOT } from './repo-root.mjs';

/** 受保护的目标。名是报给人看的，判据在 `认` 里。 */
const 目标 = [
  {
    名: 'book_file.path',
    认(s) {
      const m = /update\s+book_file\s+set\s+([\s\S]{0,200}?)\s+where\b/i.exec(s);
      return !!m && /\bpath\s*=/i.test(m[1]);
    },
  },
  {
    名: 'book_file.content_hash',
    认(s) {
      const m = /update\s+book_file\s+set\s+([\s\S]{0,200}?)\s+where\b/i.exec(s);
      return !!m && /\bcontent_hash\s*=/i.test(m[1]);
    },
  },
  {
    名: 'chapter 表',
    // `chapter\b` **不会**匹配 `chapter_fts`（`_` 是单词字符）——所以
    // 全文索引那条不会被这条顺手算进来，两条判据各管各的。
    认: (s) => /\b(?:insert\s+into|update|delete\s+from)\s+chapter\b/i.test(s),
  },
  {
    名: 'chapter_fts',
    认: (s) => /\b(?:insert\s+into|update|delete\s+from)\s+chapter_fts\b/i.test(s),
  },
];

/**
 * 有资格写的是哪几处。
 *
 * ⚠️ **改这张表就是改判据**——加一行之前先答一句：
 * 「这一处为什么不能走已有的那条正路？」答不上来就别加。
 */
const 主人 = {
  'src/core/scan.ts': ['book_file.path', 'book_file.content_hash', 'chapter 表'],
  'src/core/rename.ts': ['book_file.path'],
  'src/main/rpc.ts': ['book_file.content_hash'],
  'src/core/db.ts': ['chapter_fts'],
  'src/core/search.ts': ['chapter_fts'],
};

/** 扫源码文件（只收 `.ts`，不含 `.test.ts`——测试本来就要直接写这些造夹具） */
function 源文件(目录, 出来 = []) {
  for (const 名 of readdirSync(目录)) {
    const p = join(目录, 名);
    if (statSync(p).isDirectory()) {
      源文件(p, 出来);
    } else if (名.endsWith('.ts') && !名.endsWith('.test.ts')) {
      出来.push(p);
    }
  }
  return 出来;
}

/**
 * 把源码里所有**字符串字面量**掏出来。
 *
 * 单引号、双引号、模板串都算——SQL 三种里面都出现过。
 * 反斜杠转义照��，否则 `'it\'s'` 会在中间截断。
 */
export function 字符串(源码) {
  const 出 = [];
  let i = 0;
  while (i < 源码.length) {
    const c = 源码[i];
    if (c === '/' && 源码[i + 1] === '/') {
      while (i < 源码.length && 源码[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && 源码[i + 1] === '*') {
      i += 2;
      while (i < 源码.length && !(源码[i] === '*' && 源码[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const 引 = c;
      let s = '';
      i++;
      while (i < 源码.length && 源码[i] !== 引) {
        if (源码[i] === '\\') {
          s += 源码[i + 1] ?? '';
          i += 2;
        } else {
          s += 源码[i];
          i++;
        }
      }
      i++;
      出.push(s);
      continue;
    }
    i++;
  }
  return 出;
}

const 文件 = 源文件(join(ROOT, 'src'));

/** 扫出来的问题：`相对路径` + `目标名` */
const 问题 = [];
for (const f of 文件) {
  const 相对路径 = relative(ROOT, f).split(sep).join('/');
  const 串 = 字符串(readFileSync(f, 'utf8'));
  for (const s of 串) {
    for (const t of 目标) {
      if (t.认(s) && !(主人[相对路径] ?? []).includes(t.名)) {
        问题.push(`${相对路径} → ${t.名}`);
      }
    }
  }
}

/*
 * **自检**：合成的坏例子必须被抓出来。
 *
 * ⚠️ **自检要自己喂自己**，不能拿「扫出来 0 处」当自检——
 * 那和「永远绿的断言」是同一个病：判据写错了也照样绿。
 * 这里拿三段合成 SQL 试：两个该抓、一个（主人名下的）不该抓。
 */
const 试 = [
  { 串: "update book_file set path = ? where id = ?", 该抓: true },
  { 串: "update book_file set size = ?, mtime = ?, content_hash = ? where id = ?", 该抓: true },
  { 串: "insert into chapter(file_id, idx, title, offset, length) values(?,?,?,?,?)", 该抓: true },
  { 串: "delete from chapter_fts where book_id = ?", 该抓: true },
  { 串: "update book_file set excluded = 1 where path = ?", 该抓: false },
  { 串: "select id, path, size from book_file where id = ?", 该抓: false },
  { 串: "create virtual table chapter_fts using fts5(content, book_id)", 该抓: false },
];
for (const t of 试) {
  const 抓到了 = 目标.some((x) => x.认(t.串));
  if (抓到了 !== t.该抓) {
    console.error(`✗ 自检没过：「${t.串}」${t.该抓 ? '该抓没抓' : '不该抓却抓了'}`);
    process.exit(2);
  }
}

/** 主人表也得自检：登记的每个文件都得真的存在，不然这张表自己会烂 */
for (const f of Object.keys(主人)) {
  if (!文件.some((x) => relative(ROOT, x).split(sep).join('/') === f)) {
    console.error(`✗ 自检没过：主人表里登记的「${f}」不存在了——它被改名或删掉了？`);
    process.exit(2);
  }
}

if (问题.length) {
  for (const p of [...new Set(问题)]) console.log(`⚠ ${p}`);
  console.log(
    '\n这几处有唯一的写入者：扫描器写 path / content_hash / chapter，'
      + '改名写 path，追更写 content_hash，迁移和索引器管全文索引。'
      + '\n别的地方碰它们，记录和磁盘就对不上（book_file.path）或'
      + '下次解析就被覆盖（chapter / chapter_fts）。'
      + '\n确实该由新代码写的话，把「相对路径 → 目标名」登记进 scripts/no-direct-writes.mjs 的 `主人` 表，'
      + '\n并写清为什么不能走已有的那条正路。',
  );
  process.exit(1);
}

console.log('✔ 受保护的几处只有一个写入者（book_file.path / content_hash / chapter / chapter_fts）');
