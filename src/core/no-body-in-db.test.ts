/**
 * **铁律 2「不存正文」——它得是一条能被验的，而不是一句写着的。**
 *
 * 铁律 2 原文：**数据库只存元数据和 `(offset, length)` 章节索引，正文永远按偏移量从原 txt 读。**
 *
 * ⚠️ **这条以前只有一句文字守着，而它恰恰是最该有一条测试的一条**——
 * 「顺手把正文缓存一份」不会报错、不会让测试变红，它只是让库慢慢长到几 GB。
 *
 * **这条测试用最硬的方式验它：把一句暗号写进原文件，然后 grep 整个库文件。**
 * 库文件里出现那串字，就说明正文进了库——这比「检查 schema 有没有某列」强，
 * 因为它不依赖「谁该写哪一列」这种约定，它直接看结果。
 *
 * ── 一个必须写下来的例外：全文索引 ────────────────────────
 *
 * **`chapter_fts` 里确实存着正文——整章的全文。**
 * `buildIndex` 插进去的是 `ch.text`（清洗后的整章正文），不是片段。
 * 而 `backup.ts` 故意**不带**它（备份里重建就有），正因为它是派生数据。
 *
 * 所以铁律 2 的准确说法是：
 *
 *   **业务表不存正文；`chapter_fts` 是唯一的例外，而它是派生数据——删掉索引正文就没了。**
 *
 * ⚠️ **这个例外以前没写在任何地方**，而 AGENTS.md 那句「数据库只存元数据」是**假的**
 * （建过索引的库不是这样）。这里把它钉下来，正文那句也一并改准。
 *
 * ⚠️ **顺带量到的一件事**：删掉索引之后，正文**仍然留在库文件里**——
 * sqlite 的空闲页不擦除内容（freelist 页留着原字节），VACUUM 也不等于立刻归零。
 * 所以「删索引省空间」省的是 FTS 索引本身，不是那份已经落盘的正文字节。
 * **这不是 bug，是 sqlite 的行为**——但它意味着「正文不进库」这句话
 * **只对没建过索引的库成立**，对已经建过的库不成立。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.ts';
import { scanRoot } from './scan.ts';
import { buildIndex, dropIndex } from './search.ts';
import { exportBackup } from './backup.ts';
import { FileCache } from './reader.ts';

/** 一句只应该留在原文件里的字。它得够独特，grep 整个库文件才认得出。 */
const 暗号 = 'ZHENTONG9F3A-ZHI-HUAI-ZAI-YUAN-WEN-JIAN-LI';

let dir: string;
let lib: string;
let dbPath: string;
let db: DatabaseSync;

/**
 * 建一本够长的书。**必须越过 10KB 的收录下限**（`scan.ts` 的 10240 字节），
 * 而**被体积下限滤掉是静默的**——不越过它，扫描报告六项全是 0，
 * 这条测试会拿着一个空库说「正文没进库」。
 */
function 写书(暗号行 = true): void {
  const filler = Array.from({ length: 200 }, () => '风雪夜归人，孤灯照旧影。').join('\n');
  writeFileSync(
    join(lib, '《示例书甲》示例某人甲.txt'),
    ['第一章 起', '第二章 承']
      .map((t) => `${t}\n${暗号行 ? 暗号 + '\n' : ''}${filler}\n`)
      .join(''),
    'utf8',
  );
}

/**
 * 库文件里那串字出现了几次。
 *
 * ⚠️ **必须连 `-wal` 一起读**：库开的是 WAL 模式，新写的数据先落在
 * `library.db-wal` 里，主库文件还是旧的。**只读主库文件的话，
 * 这条测试会拿着一个空库说「正文没进库」**——那是个永远绿的假断言。
 */
function 暗号出现次数(): number {
  let n = 0;
  for (const f of [dbPath, dbPath + '-wal']) {
    if (!existsSync(f)) continue;
    n += readFileSync(f).toString('latin1').split(暗号).length - 1;
  }
  return n;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'novel-nobody-'));
  lib = join(dir, 'books');
  mkdirSync(lib);
  dbPath = join(dir, 'library.db');
  db = openDb(dbPath);
  写书();
  const rootId = Number(db.prepare('insert into library_root(path) values(?)').run(lib).lastInsertRowid);
  await scanRoot(db, { id: rootId, path: lib });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('正文一个字都不许进业务表——用暗号 grep 整个库文件验', () => {
  // 夹具本身得站得住：章节切出来了，那「正文有没有进库」才是个真问题
  assert.equal(
    (db.prepare('select count(*) n from chapter').get() as { n: number }).n,
    2,
    '夹具没切出章节——章节为 0 的话这条断言是空的',
  );
  assert.equal(
    暗号出现次数(),
    0,
    '正文原封不动躺在库文件里了（铁律 2）。'
      + '正文只能按 (offset, length) 从原 txt 读，任何「顺手缓存一份」都不许。',
  );
});

test('chapter 表只存 (offset, length) 索引，没有正文列', () => {
  const 列 = (db.prepare('PRAGMA table_info(chapter)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.deepEqual(
    列,
    ['id', 'file_id', 'idx', 'volume', 'title', 'offset', 'length'],
    'chapter 表的列变了。铁律 2 说这里只存 (offset, length) 索引——'
      + '多一列就可能是正文的第一块砖。加列之前先回去改 spec。',
  );
});

test('不许有任何一张业务表拿这种列名装正文', () => {
  /*
   * 这一条兜的是「顺手把正文缓存一份」那个具体动作：
   * 加一列 `content` / `body` / `text`，把整章正文塞进去。
   *
   * ⚠️ **只查列名，不查白名单**——查白名单（每张表允许哪些列）太脆：
   * 加一个无害的列（`book.publisher` 之类）也会红，而那不是问题。
   * 列名黑名单只拦**一眼就是正文**的那些名字，别的照常加。
   */
  const 禁 = new Set(['content', 'body', 'text', 'raw', 'raw_text', 'full_text', 'contents', '正文']);
  const 表 = db
    .prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const 坏的: string[] = [];
  for (const t of 表) {
    // `chapter_fts` 是 FTS5 虚拟表：它的 `content` 是 FTS5 自己的列名，
    // 而且那个例外是**明写着的**（见本文件顶部）——所以跳过它和它的影子表。
    if (t.name.startsWith('chapter_fts')) continue;
    for (const c of db.prepare('PRAGMA table_info(' + t.name + ')').all() as Array<{ name: string }>) {
      if (禁.has(c.name.toLowerCase())) 坏的.push(`${t.name}.${c.name}`);
    }
  }
  assert.deepEqual(坏的, [], `这几列看起来是拿来装正文的：${坏的.join('、')}`);
});

test('全文索引是唯一的例外，而它是派生数据——删掉索引正文就没了', async () => {
  /*
   * ⚠️ **这条是「例外」那半边**：业务表不许存正文（上面三条），
   * 但 `chapter_fts` **确实存着整章全文**——`buildIndex` 插的是 `ch.text`。
   *
   * 它之所以能当例外，是因为它是**派生数据**：原文件还在，随时能重建。
   * 而「能重建」这件事得被验出来，否则「它是派生数据」只是一句自我安慰。
   */
  const cache = new FileCache();
  try {
    await buildIndex(db, cache, undefined, undefined);
  } finally {
    await cache.releaseAll();
  }
  const 行数 = (db.prepare('select count(*) n from chapter_fts').get() as { n: number }).n;
  assert.equal(行数, 2, '索引没建起来——夹具有问题，不是判据有问题');
  assert.ok(
    暗号出现次数() > 0,
    '建完索引，库里居然找不到正文——那 chapter_fts 存的到底是什么？',
  );

  // 派生数据的意思是：**删掉它，正文那份就没了，能从原文件重建**
  dropIndex(db);
  assert.equal(
    (db.prepare('select count(*) n from chapter_fts').get() as { n: number }).n,
    0,
    '删索引之后 FTS 里还有东西——那它就不是派生数据，备份不该不带它',
  );
});

test('备份不带全文索引——它是派生数据，带着走只是让备份变大', () => {
  const json = JSON.stringify(exportBackup(db));
  assert.ok(!json.includes('chapter_fts'), '备份里混进了全文索引');
});
