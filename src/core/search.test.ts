import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.ts';
import { countBooks } from './library.ts';
import { scanRoot } from './scan.ts';
import { chapterBody, FileCache, readChapter } from './reader.ts';
import { splitParagraphs, 第n处 } from './paragraphs.ts';
import {
  buildIndex, dropIndex, isIndexed, indexedBooks,
  searchFullText, searchMeta, searchInBook, MIN_TRIGRAM,
} from './search.ts';
import { tagBooks } from './library.ts';
import { setBookConvertMode } from './convert.ts';
import { setPrimary } from './versions.ts';

let dir: string;
let db: DatabaseSync;
let cache: FileCache;

test('索引失败按实际成功数报告，空选择不扩大范围', async () => {
  const files = db.prepare('select book_id,path from book_file order by id').all() as Array<{book_id:number;path:string}>;
  rmSync(files[0].path);
  const result = await buildIndex(db, cache, undefined, [files[0].book_id]);
  assert.equal(result.chapters, 0);
  assert.equal((result as {failed?:number}).failed, 2);
  assert.equal((result as {attempted?:number}).attempted, 2);
  const empty = await buildIndex(db, cache, undefined, []);
  assert.equal(empty.chapters, 0);
  assert.equal((db.prepare('select count(*) n from chapter_fts').get() as {n:number}).n, 0);
});

/**
 * 每章的填充正文。**必须让整本书明显超过 10KB 的收录下限**——
 * 200 行 × 25 字节 × 2 章 ≈ 10.1KB 刚好卡在线上，书会被静默滤掉，
 * 于是所有断言都变成「查不到这本书」，看起来像搜索坏了。这个坑本项目踩过三次。
 */
const filler = Array.from({ length: 500 }, () => '寻常的一行正文。').join('\n');

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'novel-search-'));
  db = openDb(join(dir, 'library.db'));
  const lib = join(dir, 'books');
  mkdirSync(lib);
  const rootId = Number(
    db.prepare('insert into library_root(path) values(?)').run(lib).lastInsertRowid,
  );

  writeFileSync(
    join(lib, '《示例书甲乙》示例某人甲.txt'),
    [
      `第一章 初入江湖\n少年提剑出门，风雪满衣。\n${filler}`,
      `第二章 客栈遇故人\n他在客栈里遇到了旧识。\n${filler}`,
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(lib, '示例书甲-示例某人乙.txt'),
    [`第一章 楔子\n斗气大陆，唯有强者为尊。\n${filler}`, `第二章 起风了\n他握紧了拳头。\n${filler}`].join('\n'),
    'utf8',
  );

  await scanRoot(db, { id: rootId, path: lib });
  cache = new FileCache();
});

afterEach(async () => {
  await cache.releaseAll();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('元数据搜索不需要索引，随时能用', () => {
  assert.equal(isIndexed(db), false);
  const r = searchMeta(db, '示例某人甲') as Array<{ title: string }>;
  assert.deepEqual(r.map((x) => x.title), ['示例书甲乙']);
});

test('标签也能搜到', () => {
  const id = (db.prepare("select id from book where title='示例书甲'").get() as { id: number }).id;
  tagBooks(db, [id], ['热血']);
  const r = searchMeta(db, '热血') as Array<{ title: string }>;
  assert.deepEqual(r.map((x) => x.title), ['示例书甲']);
});

test('没建索引就搜正文要明确报错，不能假装没结果', () => {
  assert.throws(() => searchFullText(db, '客栈里'), /没有任何书建过正文索引/);
});

test('建索引后能搜到正文，并给出上下文片段', async () => {
  const r = await buildIndex(db, cache);
  assert.equal(r.chapters, 4);
  assert.equal(isIndexed(db), true);

  const hits = searchFullText(db, '客栈里');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].bookTitle, '示例书甲乙');
  assert.equal(hits[0].chapterTitle, '第二章 客栈遇故人');
  assert.match(hits[0].snippet, /【客栈里】/, '命中词要标出来');
});

test('全库搜索片段和落点对应同一处可见命中', async () => {
  const { book_id: bookId, path } = db.prepare('select book_id, path from book_file order by id').get() as {
    book_id: number; path: string;
  };
  writeFileSync(path, [
    '第一章 新篇',
    '<img src="https://example.com/Beacon.png">',
    filler,
    '前一句写着 BEACON，后一句也有 BEACON。',
  ].join('\n'));
  const root = db.prepare('select id, path from library_root').get() as { id: number; path: string };
  await scanRoot(db, root);
  await buildIndex(db, cache, undefined, [bookId]);

  for (const [query, expected] of [['beacon', 'BEACON'], ['be', 'BE']]) {
    const [hit] = searchFullText(db, query);
    assert.ok(hit, query);
    const { text } = await readChapter(db, cache, bookId, hit.chapterIdx);
    assert.equal(hit.anchor.text, expected);
    assert.equal(hit.anchor.offset, text.indexOf('BEACON'));
    assert.equal(text.slice(hit.anchor.offset, hit.anchor.offset + expected.length), expected);
    assert.ok(hit.snippet.includes('前一句写着 【' + expected + '】'));
  }
  assert.deepEqual(searchFullText(db, 'Beacon.png'), [], '插图地址不是可定位的正文');
});

test('全库搜索的名额只计算正文命中', () => {
  const insert = db.prepare('insert into chapter_fts(content, book_id, chapter_idx) values(?, 1, ?)');
  for (let idx = 0; idx < 200; idx++) insert.run('<img src="https://beacon.example/cover.png">', idx);
  insert.run('The lighthouse beacon lit the coast.', 200);
  insert.run('Another beacon shone from the cliff.', 201);

  for (const query of ['beacon', 'be']) {
    assert.deepEqual(searchFullText(db, query).map((hit) => hit.chapterIdx), [200, 201]);
    assert.deepEqual(searchFullText(db, query, 1).map((hit) => hit.chapterIdx), [200]);
    assert.deepEqual(searchFullText(db, query, 0), []);
  }
});

test('两个字的查询也必须搜得到（trigram 搜不了，得回落 LIKE）', async () => {
  await buildIndex(db, cache);
  // 这条是这个模块存在的理由：trigram 要求 ≥3 字，直接用它的话
  // 用户搜「客栈」会得到「无结果」，而那是句假话
  assert.ok('客栈'.length < MIN_TRIGRAM);
  const hits = searchFullText(db, '客栈');
  assert.ok(hits.length >= 1, '两个字也得有结果');
  assert.match(hits[0].snippet, /【客栈】/);
});

test('搜不到的词就是搜不到', async () => {
  await buildIndex(db, cache);
  assert.equal(searchFullText(db, '这个词整本书都没有').length, 0);
});

test('关掉索引会清空并禁用正文搜索', async () => {
  await buildIndex(db, cache);
  dropIndex(db);
  assert.equal(isIndexed(db), false);
  assert.equal((db.prepare('select count(*) n from chapter_fts').get() as { n: number }).n, 0);
  assert.throws(() => searchFullText(db, '客栈里'), /没有任何书建过正文索引/);
});

/*
 * **章节换了，索引就得作废。**
 *
 * `chapter_fts` 是按「书 + 章号」存的派生数据。追更、换章节规则、批量重新解析
 * 都只换 `chapter` 表，索引原来一直没人清：搜出来的是旧正文、旧章号，
 * 点过去会落到另一章、或者直接报「这本书没有第 N 章」。
 */
test('重新解析之后，这本书的旧索引要作废（不能搜出已经不存在的章）', async () => {
  const id = (db.prepare("select id from book where title='示例书甲乙'").get() as { id: number }).id;
  const file = (
    db.prepare('select path from book_file where book_id = ? and is_primary = 1').get(id) as {
      path: string;
    }
  ).path;
  await buildIndex(db, cache);
  assert.ok(searchFullText(db, '少年提剑出门').length >= 1, '夹具：先确认旧正文搜得到');

  // 追更 / 换规则：正文整体换掉，size + mtime 都变，扫描就会重新解析
  writeFileSync(
    file,
    [
      `第一章 新篇\n这里换成了全新的句子。\n${filler}`,
      `第二章 又一篇\n另一段全新的内容。\n${filler}`,
    ].join('\n'),
    'utf8',
  );
  const 未来 = new Date(Date.now() + 10_000);
  utimesSync(file, 未来, 未来);
  const root = db.prepare('select id, path from library_root').get() as { id: number; path: string };
  await scanRoot(db, { id: root.id, path: root.path });

  assert.equal(
    searchFullText(db, '少年提剑出门').length,
    0,
    '旧正文不能还从索引里冒出来——它已经不在任何一章里了',
  );
  assert.ok(
    !indexedBooks(db).some((b) => b.bookId === id),
    '这本书的索引行要清掉（剩下的那一本书还在索引里）',
  );
});

test('删掉建过索引的书，它的索引行要一起没——不留点不开的幽灵结果', async () => {
  const id = (db.prepare("select id from book where title='示例书甲乙'").get() as { id: number }).id;
  await buildIndex(db, cache, undefined, [id]);
  assert.ok(searchFullText(db, '少年提剑出门').length >= 1);

  db.prepare('delete from book where id = ?').run(id);

  assert.equal(
    (db.prepare('select count(*) n from chapter_fts where book_id = ?').get(id) as { n: number }).n,
    0,
    '书没了，指向它的搜索结果也不该留着',
  );
});

test('换主文件之后这本书的索引也要作废——索引跟着主文件的章节走', async () => {
  const id = (db.prepare("select id from book where title='示例书甲乙'").get() as { id: number }).id;
  await buildIndex(db, cache, undefined, [id]);
  assert.ok(searchFullText(db, '少年提剑出门').length >= 1);

  const f = db.prepare(
    'select id, root_id, path, size, mtime from book_file where book_id = ? and is_primary = 1',
  ).get(id) as { id: number; root_id: number | null; path: string; size: number; mtime: number };
  const 第二份 = Number(
    db.prepare(
      'insert into book_file(book_id, root_id, path, size, mtime, is_primary) values(?,?,?,?,?,0)',
    ).run(id, f.root_id, `${f.path}.第二版`, f.size, f.mtime).lastInsertRowid,
  );
  setPrimary(db, 第二份);

  assert.equal(
    (db.prepare('select count(*) n from chapter_fts where book_id = ?').get(id) as { n: number }).n,
    0,
    '主文件换了，旧索引指向的是另一份章节，必须清掉',
  );
});

test('书内搜索不依赖索引', async () => {
  const bookId = (db.prepare("select id from book where title='示例书甲乙'").get() as { id: number }).id;
  assert.equal(isIndexed(db), false, '故意不建索引');

  const hits = await searchInBook(db, cache, bookId, '客栈');
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].chapterIdx, 1);
  assert.match(hits[0].snippet, /【客栈】/);
});

test('书内搜索只在这一本里找', async () => {
  const bookId = (db.prepare("select id from book where title='示例书甲'").get() as { id: number }).id;
  assert.equal((await searchInBook(db, cache, bookId, '客栈')).length, 0, '那是另一本书里的词');
  assert.ok((await searchInBook(db, cache, bookId, '斗气')).length >= 1);
});

test('书内搜索跳过插图属性，保留图后命中的原文偏移', async () => {
  const lib = join(dir, 'books');
  const tag = '<img src="https://example.invalid/暗号/藏图.png">';
  const mixed = `图前有暗号。${tag}图后也有暗号，另一个暗号。`;
  const line = `前半${tag}后半`;
  writeFileSync(join(lib, '示例书插图.txt'), `第一章 开篇\n${mixed}\n${line}\n${filler}`, 'utf8');
  const rootId = Number(db.prepare('select id from library_root').get()!.id);
  await scanRoot(db, { id: rootId, path: lib });
  const bookId = Number(db.prepare("select id from book where title='示例书插图'").get()!.id);
  const hits = await searchInBook(db, cache, bookId, '暗号');
  assert.deepEqual(hits.map(({ ordinal }) => ordinal), [1, 2, 3]);
  assert.deepEqual(hits.map(({ snippet }) => snippet), ['图前有【暗号】。', '图后也有【暗号】，另一个暗号。', '图后也有暗号，另一个【暗号】。']);
  assert.deepEqual(await searchInBook(db, cache, bookId, '藏图'), []);
  assert.deepEqual(await searchInBook(db, cache, bookId, '前半后半'), []);

  const chapter = await readChapter(db, cache, bookId, 0);
  const body = chapterBody(chapter);
  const paras = splitParagraphs(body);
  assert.equal(第n处(chapter.title, paras, '暗号', 1)?.offset, body.indexOf('图前'));
  assert.equal(第n处(chapter.title, paras, '暗号', 2)?.offset, body.indexOf('图后'));
  const last = 第n处(chapter.title, paras, '暗号', 3)!;
  assert.equal(last.offset + last.within, body.indexOf('另一个暗号') + '另一个'.length);
});

test('索引存的是清洗后的正文，搜到的片段和阅读器里看到的一致', async () => {
  // 往正文里塞一条会被内置规则删掉的广告行
  const lib = join(dir, 'books');
  writeFileSync(
    join(lib, '带广告的书.txt'),
    `第一章 起\n正文第一句。\n手机站阅读 m.example.com\n${filler}\n第二章 承\n正文第二句。\n${filler}`,
    'utf8',
  );
  const rootId = (db.prepare('select id from library_root').get() as { id: number }).id;
  await scanRoot(db, { id: rootId, path: lib });
  await buildIndex(db, cache);

  assert.equal(searchFullText(db, '手机站阅读').length, 0, '被清洗掉的内容不该出现在搜索结果里');
  assert.ok(searchFullText(db, '正文第一句').length >= 1);
});

/** 两本书的 id。扫描后按书名取，不硬编码——扫描顺序不保证 */
const idOf = (title: string): number =>
  (db.prepare('select id from book where title = ?').get(title) as { id: number }).id;

test('按书建索引：只灌这一本，别的书不受影响', async () => {
  // 原来 buildIndex 无脑 `delete from chapter_fts`——给第二本建索引
  // 会把第一本的悄悄删掉，用户完全看不出来
  const b1 = idOf('示例书甲乙');
  const b2 = idOf('示例书甲');

  await buildIndex(db, cache, undefined, [b1]);
  const after1 = indexedBooks(db);
  assert.deepEqual(after1.map((x) => x.bookId), [b1]);

  await buildIndex(db, cache, undefined, [b2]);
  const after2 = indexedBooks(db).map((x) => x.bookId).sort();
  assert.deepEqual(after2, [b1, b2].sort(), '第一本的索引不能被第二本冲掉');
});

test('删索引也能按书删', async () => {
  const b1 = idOf('示例书甲乙');
  const b2 = idOf('示例书甲');
  await buildIndex(db, cache, undefined, [b1, b2]);
  assert.equal(indexedBooks(db).length, 2);

  dropIndex(db, [b1]);
  assert.deepEqual(indexedBooks(db).map((x) => x.bookId), [b2]);
  assert.equal(isIndexed(db), true, '还有一本建着，正文搜索仍然可用');

  dropIndex(db, [b2]);
  assert.equal(isIndexed(db), false, '一本都没有了才算没索引');
});

test('重复给同一本建索引不会翻倍', async () => {
  const b1 = idOf('示例书甲乙');
  await buildIndex(db, cache, undefined, [b1]);
  const n1 = indexedBooks(db)[0].chapters;
  await buildIndex(db, cache, undefined, [b1]);
  assert.equal(indexedBooks(db)[0].chapters, n1, '重建要先清掉旧的，不然章节条目会翻倍');
});

test('书内搜索：跨窗口边界的匹配不会丢', async () => {
  // 顺序扫是按 4MB 窗口切的，窗口对齐到行边界。不对齐的话，
  // 正好落在断点上的那一行会被劈成两半，匹配就消失了——
  // 而且**只在大文件上复现**，小文件测试全绿
  const cache2 = new FileCache();
  const lib = join(dir, 'books');
  const many = Array.from(
    { length: 4000 },
    (_, i) => `第${i + 1}章 标题\n这一行里有独特词组${i}，用来定位。\n${filler}`,
  ).join('\n');
  writeFileSync(join(lib, '《大书》作者：某人.txt'), many, 'utf8');
  const rootId = (db.prepare('select id from library_root limit 1').get() as { id: number }).id;
  await scanRoot(db, { id: rootId, path: lib });

  const id = (db.prepare("select id from book where title = '大书'").get() as { id: number }).id;
  // 挑几个分布在全书各处的词，覆盖多个窗口
  for (const n of [0, 1500, 2999, 3999]) {
    const r = await searchInBook(db, cache2, id, `独特词组${n}，`);
    assert.equal(r.length, 1, `独特词组${n} 应该正好命中一次，实际 ${r.length}`);
  }

  // 相同内容 UTF-16LE 编码：4MB 窗口跨越时不能因 0x0a 单字节切分造成 1 字节错位乱码
  writeFileSync(join(lib, '《大书十六》作者：某人.txt'), Buffer.from(many, 'utf16le'));
  await scanRoot(db, { id: rootId, path: lib });
  const id16 = (db.prepare("select id from book where title = '大书十六'").get() as { id: number }).id;
  for (const n of [0, 1500, 2999, 3999]) {
    const r = await searchInBook(db, cache2, id16, `独特词组${n}，`);
    assert.equal(r.length, 1, `UTF-16LE 独特词组${n} 应该正好命中一次，实际 ${r.length}`);
  }
  await cache2.releaseAll();
});

test('书内搜索：命中要落在正确的章里', async () => {
  const cache2 = new FileCache();
  const id = (db.prepare("select id from book where title = '示例书甲乙'").get() as { id: number }).id;
  const r = await searchInBook(db, cache2, id, '客栈里遇到了旧识');
  assert.equal(r.length, 1);
  assert.equal(r[0].chapterIdx, 1, '这句在第二章');
  assert.match(r[0].chapterTitle, /客栈/);
  assert.match(r[0].snippet, /【客栈里遇到了旧识】/);
  await cache2.releaseAll();
});

test('书内搜索不需要索引', async () => {
  // 全文索引是按书建的、多数书没建。书内搜索必须任何时候都能用
  assert.equal(isIndexed(db), false);
  const cache2 = new FileCache();
  const id = (db.prepare("select id from book where title = '示例书甲'").get() as { id: number }).id;
  const r = await searchInBook(db, cache2, id, '唯有强者为尊');
  assert.equal(r.length, 1);
  await cache2.releaseAll();
});

/*
 * **搜出来的结果要带着评价。**
 * 「下次不用再想这本我看过没」是这个应用的正事，而用户最常走的路就是
 * 在全库搜索里打书名——卡片上兑现了那句「烂尾了别看」，
 * 搜索结果里原来只有书名/作者/标签，恰好在最该回答的地方不答。
 */
test('搜书名的结果里带着评分和短评', () => {
  const id = (db.prepare("select id from book where title='示例书甲乙'").get() as { id: number }).id;
  db.prepare("update reading_state set rating = 2, comment = '烂尾了别看' where book_id = ?").run(id);

  const r = searchMeta(db, '示例书甲乙') as Array<Record<string, unknown>>;
  assert.equal(r.length, 1);
  assert.equal(r[0].rating, 2, `没带评分：${JSON.stringify(r[0])}`);
  assert.equal(r[0].comment, '烂尾了别看');
});

/*
 * **搜出来一堆的时候，有话说的那几本要排在最前面。**
 *
 * 这个应用的正事是「下次不用再想这本我看过没」，而真实库里搜一个常用字
 * 回来一千行上下（当场量的：「的」1022、「之」975、「天」984），按书名排的话
 * 我评过的那几本可能在第 180 位——那堵墙里恰好埋着唯一能回答那个问题的几行。
 *
 * 判据分两档：评价过的（口径走 `ratedSql`，和「我的书评」那一档一致）最前，
 * 其次是打开过的。**书名那一档不动**：它是码位序，只保证同前缀的挨在一起。
 */
test('搜索结果里，评价过的排最前，其次是读过的', () => {
  const mk = (title: string) => Number(
    db.prepare('insert into book(title) values(?)').run(title).lastInsertRowid,
  );
  // 书名故意让码位序和期望顺序相反：丙 < 乙 < 甲（U+4E19 < U+4E59 < U+7532）
  const rated = mk('甲测试书');
  const read = mk('乙测试书');
  const cold = mk('丙测试书');
  for (const id of [rated, read, cold]) {
    db.prepare("insert into reading_state(book_id, status) values(?, 'none')").run(id);
  }
  db.prepare("update reading_state set comment = '烂尾了别看' where book_id = ?").run(rated);
  db.prepare("update reading_state set last_read_at = datetime('now') where book_id = ?").run(read);

  const got = (searchMeta(db, '测试书') as Array<{ title: string }>).map((x) => x.title);
  assert.deepEqual(got, ['甲测试书', '乙测试书', '丙测试书'],
    `按书名排的话应该是 丙乙甲，拿到的是 ${got.join('/')}`);
});

/*
 * **自己写的那句话也要能搜到。**
 *
 * 这个应用存下来的最有用的东西就是「烂尾了别看」这种话，而全库搜索原来搜不到它：
 * 结果表里**显示**短评（那一轮的理由是「用户最常走的就是在这儿搜书名」），
 * 却不按它匹配——「我记得给哪本书写过『烂尾』」这个问题答不上来。
 *
 * ⚠️ **只加在 `searchMeta`，不加进 `buildFilter`。** 书架那个搜索框喂给
 * 「批量打标签」「批量改状态」的正是它的筛选条件——往里塞一个新的匹配面，
 * 等于**悄悄加宽了那两个批量操作的作用范围**。同 AGENTS.md 里
 * 「把标签并进书架那个框会顺带加宽批量的范围」那条，判据一样。
 */
test('全库搜索能按短评和弃坑原因找到书', () => {
  const a = Number(db.prepare("insert into book(title) values('书名里没有那个词')").run().lastInsertRowid);
  const b = Number(db.prepare("insert into book(title) values('另一本')").run().lastInsertRowid);
  for (const id of [a, b]) {
    db.prepare("insert into reading_state(book_id, status) values(?, 'none')").run(id);
  }
  db.prepare("update reading_state set comment = '前面神作，后面烂尾了别看' where book_id = ?").run(a);
  db.prepare("update reading_state set status = 'dropped', drop_reason = '主角太蠢' where book_id = ?").run(b);

  const byComment = (searchMeta(db, '烂尾') as Array<{ title: string }>).map((x) => x.title);
  assert.deepEqual(byComment, ['书名里没有那个词'], '按短评找不到——那句话正是最该找到的东西');

  const byReasonHits = searchMeta(db, '主角太蠢') as Array<{ title: string; comment: string | null }>;
  assert.deepEqual(byReasonHits.map((x) => x.title), ['另一本'], '弃坑原因同理');
  assert.equal(byReasonHits[0].comment, '主角太蠢', '弃坑原因作为短评回传供展示');

  db.prepare("update book set aliases = '旧名孤舟' where id = ?").run(b);
  db.prepare("update reading_state set comment = '不想再读' where book_id = ?").run(b);
  assert.equal((searchMeta(db, '孤舟')[0] as { aliases: string }).aliases, '旧名孤舟');
  assert.equal((searchMeta(db, '主角太蠢')[0] as { dropReason: string }).dropReason, '主角太蠢');

  // 顺带确认没有把书架那个框也改宽：批量操作靠的是它
  assert.equal(countBooks(db, { keyword: '烂尾' }), 0, 'buildFilter 不该按短评匹配');
});

/*
 * 下面两条钉的是「用户输进搜索框的字，一律是要找的字，不是语法」。
 * 这两个洞活到今天正是因为没人写过断言：19 条测试没有一条喂过特殊字符。
 */

test('FTS5 的操作符不许漏到用户面前——整串当短语搜', async () => {
  await buildIndex(db, cache);
  // 原来这五个查询每一个都把 fts5 的英文报错原样甩到搜索框下面
  for (const q of ['少年 AND 提剑', '斗气-大陆', 'x:y', '100%', '价格闯关"']) {
    assert.doesNotThrow(() => searchFullText(db, q), `搜「${q}」抛了`);
  }
  // 「所见即所搜」：AND 是要找的三个字母，不是操作符
  assert.equal(searchFullText(db, '少年提剑').length, 1);
  assert.equal(searchFullText(db, '少年 AND 提剑').length, 0);
});

test('% 和 _ 是字面量，不是通配符——三处 like 都要转义', async () => {
  // 书架顶上那个框（buildFilter）：搜一个 % 原来等于「全部」
  assert.equal(countBooks(db), 2);
  assert.equal(countBooks(db, { keyword: '%' }), 0);
  assert.equal(countBooks(db, { keyword: '_' }), 0);
  // 全库搜索的元数据档（书名 / 作者 / 标签 / 短评）
  assert.equal((searchMeta(db, '%') as unknown[]).length, 0);
  // 正文短查询的回落路径（短于 3 字走 like 扫索引表）
  await buildIndex(db, cache);
  assert.equal(searchFullText(db, '%').length, 0);
  assert.equal(searchFullText(db, '_').length, 0);
});

/*
 * **书内搜索搜的是「屏幕上那份字」。**
 *
 * `readChapter` 走的是清洗 + 繁简转换两道（reader.ts:228-233，顺序是先清洗再转换），
 * 而书内搜索原来只套清洗——整个 `search.ts` 不 import `convert.ts`。于是打开
 * 「显示繁体」的一本简体书，满屏是繁体，用户照着屏幕打「客棧」得到的是
 * **「没有找到」**，而那句话是假话：词就在眼前，只是文件里存的是简体。
 * 这一族本仓库记过很多回——「没找到」和「不存在」长得一模一样。
 *
 * 所以判据是**跟着这一本书的模式走**，而不是把两个方向都搜一遍：
 * 搜的就该是看得见的字形。片段和章名同理——`convert.preview` 转的是渲染进程
 * 看到的节点文字，`reader.ts:236-248` 那段记着章名不转的后果（`text.startsWith(title)`
 * 不成立，整章偏移集体挪一个标题的长度）。
 */
test('书内搜索：显示繁体时搜繁体词得搜得到，片段也是看得见的字形', async () => {
  const id = idOf('示例书甲乙');
  setBookConvertMode(db, id, 'to-traditional');

  const hits = await searchInBook(db, cache, id, '客棧');
  assert.ok(hits.length >= 1, '文件是简体、界面是繁体，搜繁体却一处都没有');
  assert.match(hits[0].snippet, /【客棧】/, `片段要用看得见的字形，拿到的是 ${hits[0].snippet}`);
  assert.match(hits[0].chapterTitle, /客棧/, '章名也得跟着转');
});

/**
 * 反面的一半：**「原文」模式一个方向都不转**，所以照屏幕打的繁体词在简体文件里
 * 本来就不该命中。这一条现在就是绿的——它钉的不是「修好」，是**别修过头**：
 * 将来谁把搜法改成「两个方向都试一遍」（看起来更宽松、更搜得到），
 * 搜出来的会是屏幕上根本没有的那几个字，片段和落点都对不上用户看到的正文。
 */
test('书内搜索：原文模式不擅自换字形', async () => {
  const id = idOf('示例书甲乙');
  setBookConvertMode(db, id, 'off');
  assert.equal((await searchInBook(db, cache, id, '客棧')).length, 0, '原文模式搜繁体不该命中');
  assert.ok((await searchInBook(db, cache, id, '客栈')).length >= 1, '简体原样搜仍然成立');
});

/*
 * **清洗和转换的先后是判据，不是排版。** `reader.ts:229-230` 写着理由：
 * 净化规则是按**原文字形**写的，先转换就让它们匹配不上了。
 * 当场量的这一条：那句广告行「先洗后转」得到空串，「先转后洗」得到
 * 「手機站閱讀 m.example.com」——规则整个失效，广告原样印在屏幕上。
 * 书内搜索补上转换时如果排错了序，搜出来的就是这条**已经被用户剥掉**的垃圾。
 */
test('书内搜索：先清洗再转换，顺序反了净化规则就匹配不上', async () => {
  const lib = join(dir, 'books');
  writeFileSync(
    join(lib, '《带广告的繁体显示》佚名.txt'),
    `第一章 起\n正文第一句。\n手机站阅读 m.example.com\n${filler}`,
    'utf8',
  );
  const rootId = (db.prepare('select id from library_root limit 1').get() as { id: number }).id;
  await scanRoot(db, { id: rootId, path: lib });

  const id = idOf('带广告的繁体显示');
  setBookConvertMode(db, id, 'to-traditional');
  assert.equal(
    (await searchInBook(db, cache, id, '手機站')).length,
    0,
    '搜到了转换后才成形的广告行——清洗没跑在转换前面',
  );
  // 而这一行确实被剥掉了：整行洗成空串，屏幕上根本没有那句话
  assert.equal((await searchInBook(db, cache, id, '手机站')).length, 0);
});

/*
 * **命中得说清是「本节的第几处」，只说「在哪一节」不够。**
 *
 * 界面上每一行结果都是一处，点开却都落到章首——一章动辄几万字，
 * 「他笑了笑。」在屏幕上哪儿，用户还得自己找。而**「第几处」这个数是维度为零的**：
 * 搜法本来就在一处一处地数（同一条循环里 `from = at + 词.length`），
 * 拿它当锚就不必把「文件字节偏移」换算成「清洗后、剥掉标题的正文里的字符偏移」——
 * 那中间隔着字节↔字符（GBK/UTF-16 下两者不等，`lessons.md`「偏移量是字节，不是字符」）、
 * 净化规则改长度、标题前缀（`paragraphs.ts:80-98`）、繁简字形五道，
 * 每一道都能偏，而**偏了不报错，只是跳到别处去**。
 *
 * 计数**按节分开数**，因为落点是「在这一节里找第 n 处」，跨节累加没有意义。
 */
test('书内搜索：命中带上这是本节里的第几处', async () => {
  const lib = join(dir, 'books');
  writeFileSync(
    join(lib, '《两处》佚名.txt'),
    [
      `第一章 起\n他笑了笑。\n中间一句不相干的话。\n他笑了笑。\n${filler}`,
      `第二章 承\n她摇了摇头。\n${filler}`,
    ].join('\n'),
    'utf8',
  );
  const rootId = (db.prepare('select id from library_root limit 1').get() as { id: number }).id;
  await scanRoot(db, { id: rootId, path: lib });

  const id = idOf('两处');
  const 位置 = (r: Awaited<ReturnType<typeof searchInBook>>) =>
    r.map((h) => [h.chapterIdx, h.ordinal]);

  assert.deepEqual(位置(await searchInBook(db, cache, id, '他笑了笑')), [[0, 1], [0, 2]],
    '同一章里两处要数出 1、2——否则两条结果跳回去落在同一个地方');
  assert.deepEqual(位置(await searchInBook(db, cache, id, '她摇了摇头')), [[1, 1]],
    '换一章从 1 重新数');
});
