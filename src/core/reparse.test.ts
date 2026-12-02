import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.ts';
import { scanRoot } from './scan.ts';
import { previewChapters, suggestForBook, applyRule, bookRule, clearRule } from './reparse.ts';
import { addManualBook } from './manual.ts';
import { reparseBooks } from './metadata.ts';
import { exportBackup, importBackup } from './backup.ts';

let dir: string;
let db: DatabaseSync;
let bookId: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'novel-rule-'));
  db = openDb(join(dir, 'library.db'));
  const lib = join(dir, 'books');
  mkdirSync(lib);
  const rootId = Number(
    db.prepare('insert into library_root(path) values(?)').run(lib).lastInsertRowid,
  );

  // 用内置规则认不出来的写法：以 @@@ 开头（内置规则里没有任何一条会碰它——★☆◆ 这些符号现在被 star-title 收了）
  const filler = Array.from({ length: 200 }, () => '风雪夜归人，孤灯照旧影。').join('\n');
  const text = ['@@@ 楔子', '@@@ 其一', '@@@ 其二', '@@@ 其三']
    .map((t) => `${t}\n${filler}\n`)
    .join('');
  writeFileSync(join(lib, '怪写法的书.txt'), text, 'utf8');

  await scanRoot(db, { id: rootId, path: lib });
  bookId = (db.prepare('select id from book').get() as { id: number }).id;
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const chapterCount = () =>
  (db.prepare('select count(*) n from chapter').get() as { n: number }).n;

test('内置规则认不出这种写法，走了机械分段', async () => {
  const p = await previewChapters(db, bookId);
  assert.equal(p.recognized, false);
  assert.equal(p.ruleName, 'fallback-chunk');
});

test('预览不写库', async () => {
  const before = chapterCount();
  const p = await previewChapters(db, bookId, '^@@@');

  assert.equal(p.count, 4, '预览应该算出 4 章');
  assert.deepEqual(p.titles, ['@@@ 楔子', '@@@ 其一', '@@@ 其二', '@@@ 其三']);
  assert.equal(chapterCount(), before, '只是预览，库里章节数不能变');
  assert.equal(bookRule(db, bookId), null, '也不该留下规则');
});

test('确认后才落库，并记住这条规则', async () => {
  await applyRule(db, bookId, '^@@@');

  assert.equal(chapterCount(), 4);
  assert.equal(bookRule(db, bookId), '^@@@');
  const titles = (db.prepare('select title from chapter order by idx').all() as Array<{ title: string }>)
    .map((r) => r.title);
  assert.deepEqual(titles, ['@@@ 楔子', '@@@ 其一', '@@@ 其二', '@@@ 其三']);
  assert.equal(
    (db.prepare('select chapter_count c from book_file').get() as { c: number }).c,
    4,
    '文件表上的章节数也要跟着更新',
  );
});

test('保留短章从预览、应用和重解析到备份恢复都一致', async () => {
  const { path } = db.prepare('select path from book_file where book_id = ?').get(bookId) as { path: string };
  const long = '风雪夜归人。'.repeat(200);
  writeFileSync(path, ['@@@ 开篇\n' + long, '@@@ 短章\n短正文', '@@@ 下篇\n' + long].join('\n'));
  const pattern = '^@@@';
  assert.equal((await previewChapters(db, bookId, pattern)).count, 2);

  const preview = await previewChapters(db, bookId, pattern, true);
  assert.deepEqual(preview.titles, ['@@@ 开篇', '@@@ 短章', '@@@ 下篇']);
  assert.equal(bookRule(db, bookId), null);
  assert.deepEqual(await applyRule(db, bookId, pattern, true), preview);
  assert.equal(chapterCount(), 3);
  assert.equal((await reparseBooks(db, [bookId])).ok, 1);
  assert.equal(chapterCount(), 3);

  const backup = exportBackup(db);
  assert.equal(backup.books[0].keepShortChapters, true);
  db.prepare('update parse_rule set keep_short_chapters = 0').run();
  importBackup(db, backup);
  assert.deepEqual(await previewChapters(db, bookId, pattern), preview);
});

test('改规则是覆盖，不是叠加', async () => {
  await applyRule(db, bookId, '^@@@');
  await applyRule(db, bookId, '^@@@ 其');

  // 4 = 前言 + 3 章。新规则把「@@@ 楔子」排除掉了，但它下面那段正文不能就此消失——
  // buildChapters 会把第一处命中之前的内容立成「前言」章（学 legado 的做法）。
  // 原来是直接丢掉的，用户既看不到也不会收到任何提示
  assert.equal(chapterCount(), 4, '前言 + 新规则切出的 3 章');
  assert.equal(
    (db.prepare('select title from chapter order by idx limit 1').get() as { title: string }).title,
    '前言',
  );
  assert.equal(bookRule(db, bookId), '^@@@ 其');
  assert.equal(
    (db.prepare("select count(*) n from parse_rule where book_id = ?").get(bookId) as { n: number }).n,
    1,
    '一本书只留一条规则',
  );
});

test('换规则之后阅读进度按标题跟过去', async () => {
  await applyRule(db, bookId, '^@@@');
  db.prepare('update reading_state set chapter_idx = 2, char_offset = 55 where book_id = ?').run(bookId);

  // 新规则把「@@@ 楔子」排除掉，但它那段正文变成了「前言」章占住第 0 位，
  // 所以「@@@ 其二」还在第 2 位。这条测试守的是**按标题跟过去**，不是某个固定下标——
  // 序号对不对得上不重要，读的还是不是同一章才重要
  await applyRule(db, bookId, '^@@@ 其');

  const s = db.prepare('select chapter_idx, char_offset from reading_state where book_id = ?').get(bookId) as {
    chapter_idx: number;
    char_offset: number;
  };
  const at = db.prepare('select title from chapter where idx = ?').get(s.chapter_idx) as { title: string };
  assert.equal(at.title, '@@@ 其二', '应按标题落回原来读的那一章');
  assert.equal(s.char_offset, 55);
});

test('清掉自定义规则会回到内置规则', async () => {
  await applyRule(db, bookId, '^@@@');
  assert.equal(chapterCount(), 4);

  const p = await clearRule(db, bookId);
  assert.equal(bookRule(db, bookId), null);
  assert.equal(p.recognized, false, '内置规则依然认不出，回到机械分段');
});

test('原文件暂时离线时，清除失败仍保留原来的章节规则和目录', async () => {
  await applyRule(db, bookId, '^@@@', true);
  const { path } = db.prepare('select path from book_file').get() as { path: string };
  renameSync(path, path + '.offline');
  await assert.rejects(clearRule(db, bookId));
  assert.equal(bookRule(db, bookId), '^@@@');
  assert.equal(db.prepare('select keep_short_chapters from parse_rule').get()?.keep_short_chapters, 1);
  assert.equal(chapterCount(), 4);
});

test('保存新规则失败时，旧目录、文件信息、进度和书签一起回滚', async () => {
  await applyRule(db, bookId, '^@@@');
  db.prepare("update reading_state set status = 'reading', chapter_idx = 3, char_offset = 55 where book_id = ?").run(bookId);
  db.prepare('insert into bookmark(book_id, chapter_idx) values(?, 3)').run(bookId);
  const snapshot = () => [
    db.prepare('select * from parse_rule').all(),
    db.prepare('select * from chapter order by idx').all(),
    db.prepare('select * from book_file').all(),
    db.prepare('select * from reading_state').all(),
    db.prepare('select * from bookmark').all(),
  ];
  const before = snapshot();
  db.exec("create temp trigger refuse_rule before insert on parse_rule begin select raise(abort, '规则写入失败'); end");
  await assert.rejects(applyRule(db, bookId, '^@@@ 楔'), /规则写入失败/);
  assert.deepEqual(snapshot(), before);
});

test('应用规则返回已写入的目录，即使原文件在提交时被更新', async () => {
  const { path } = db.prepare('select path from book_file').get() as { path: string };
  const preview = await previewChapters(db, bookId, '^@@@');
  db.function('replace_source', () => {
    writeFileSync(path, '只有新正文');
    return null;
  });
  db.exec('create temp trigger replace_source after insert on parse_rule begin select replace_source(); end');
  assert.deepEqual(await applyRule(db, bookId, '^@@@'), preview);
  assert.equal(chapterCount(), preview.count);
});

test('只编目的格式不能试算或保存纯文本规则', async () => {
  const pdf = join(dir, '示例书甲.pdf');
  writeFileSync(pdf, '%PDF-1.7');
  db.prepare('update book_file set path = ? where book_id = ?').run(pdf, bookId);
  const before = chapterCount();
  await assert.rejects(previewChapters(db, bookId), /纯文本/);
  await assert.rejects(suggestForBook(db, bookId), /纯文本/);
  await assert.rejects(applyRule(db, bookId, '^@@@'), /纯文本/);
  await assert.rejects(clearRule(db, bookId), /纯文本/);
  assert.equal(bookRule(db, bookId), null);
  assert.equal(chapterCount(), before);
});

/*
 * **`recognized` 挡不住「这条规则一条标题都没认出来」。**
 *
 * 《示例书》有卷标记：一条啥都不匹配的自定义标题规则，会被 `parseChapters`
 * 的按卷兜底接住——`recognized` 是 true、`ruleName` 是 `volume-only`，
 * 而用户写的正则**一行都没命中**。规则编辑器如果拿 `recognized` 当
 * 「要不要问一句」的判据，这条规则会被**直接落库**，以后每次追更都按卷切。
 * 走查里真实撞到过（《示例书》60 章，输入一条不可能匹配的规则，点「应用」
 * 没有任何确认就存进去了）。
 *
 * 判据只能是「这条规则认出几行标题」，也就是 `titleHits`。
 */
test('一条都不匹配的规则：titleHits 如实报 0，哪怕 recognized 被按卷兜底置为 true', async () => {
  const lib = join(dir, 'books');
  const rootId = (db.prepare('select id from library_root').get() as { id: number }).id;
  const filler = Array.from({ length: 80 }, () => '风雪夜归人，孤灯照旧影。').join('\n');
  const text = ['第一卷 少年游', '第一章 出发', '第二章 抵达',
    '第二卷 江湖路', '第三章 重逢', '第四章 归途']
    .map((t) => `${t}\n${filler}\n`).join('');
  writeFileSync(join(lib, '有卷标记的书.txt'), text, 'utf8');
  await scanRoot(db, { id: rootId, path: lib });
  const id = (db.prepare("select id from book where title = '有卷标记的书'").get() as { id: number }).id;

  const none = await previewChapters(db, id, '^一条都匹配不上的标题$');
  assert.equal(none.titleHits, 0, '这条规则一行标题都没认出来');
  assert.equal(none.recognized, true, '前置：卷标记把它接住了——这正是只看 recognized 会漏掉的情形');
  assert.equal(none.ruleName, 'volume-only');
  assert.equal(none.count, 2, '两卷各成一章');

  const some = await previewChapters(db, id, '^第[一二三四]章');
  assert.equal(some.titleHits, 4, '真认出标题时也要报对数，不能恒为 0');
  assert.ok(some.titles.includes('第一章 出发') && some.titles.includes('第四章 归途'));
});

test('坏正则要报清楚，且不能留下半截状态', async () => {
  await assert.rejects(() => previewChapters(db, bookId, '('), /正则无效/);
  await assert.rejects(() => applyRule(db, bookId, '['), /正则无效/);
  assert.equal(bookRule(db, bookId), null, '失败的规则不该被存下来');
});

/*
 * **没有文件的书，报错要说人话。**
 *
 * 手工添的「只有记录」那类书压根没有 txt，而「章节怎么切」这条路走得到它：
 * 卡片上那个「章节」按钮原来照样显示（只有「导出」挡了 `b.path`），
 * 点下去用户看到的是「书 9 没有主文件」——数据库里的说法，带着一个数字 id。
 * 界面那头已经把按钮挡掉了，这条断言守的是**外部工具走 rpc 进来**的那条路（§13）。
 */
test('没有文件的书要说人话，不是「书 9 没有主文件」', async () => {
  const { id } = addManualBook(db, '活着', '余华');
  await assert.rejects(
    () => previewChapters(db, id),
    (e: Error) => {
      assert.ok(!/^书 \d+ /.test(e.message), `不该甩数据库里的说法：${e.message}`);
      assert.match(e.message, /活着/, '要说是哪本书');
      // **「说了怎么办」才是重点**——只把内部话换成中文等于没修
      assert.match(e.message, /扫描|放进书库文件夹/);
      return true;
    },
  );
});

/*
 * **预览和落库必须是同一个编码。**
 *
 * 原来预览用**自动探测**、落库用**用户锁定的那个**——两套编码。
 * 于是手工指定过编码的书：预览按 utf-8 解显示「切出 4 章」，点「应用」按
 * gb18030 解，那条正则一条都匹配不上，**章节表被替换成机械分段**，
 * 而界面照样报「切出 4 章」。更糟的是匹配不上的规则被存进 `parse_rule`，
 * 以后每次追更都拿它重切——这本书**永久退回机械分段**。
 *
 * 判据一句话：**预览报出来的，必须就是落库之后的样子。**
 */
test('用户锁定过编码时，预览和落库必须是同一个答案', async () => {
  // 模拟「用户手工把编码选成 gb18030」
  db.prepare("update book_file set encoding = 'gb18030', encoding_locked = 1 where book_id = ?").run(bookId);

  const 预览 = await previewChapters(db, bookId, '^@@@');
  const 应用 = await applyRule(db, bookId, '^@@@');
  const 落库后 = chapterCount();

  assert.equal(应用.count, 落库后, '预览报的章数必须等于落库之后的章数——预览不许在骗人');
  assert.equal(预览.count, 应用.count, '预览和应用是同一条路，不许两套答案');
  const 实际标题 = (db.prepare('select title from chapter order by idx limit 1').get() as { title: string }).title;
  assert.equal(预览.titles[0], 实际标题, '预览列出来的标题必须就是库里那一条');
});

test('清除规则和应用规则能将解析失败状态刷回 ok 并清空 parse_error', async () => {
  db.prepare("update book_file set status = 'parse_failed', parse_error = '损坏的规则', failed_at = datetime('now') where book_id = ?").run(bookId);
  await clearRule(db, bookId);
  const f1 = db.prepare('select status, parse_error, failed_at, encoding from book_file where book_id = ?').get(bookId) as {
    status: string; parse_error: string | null; failed_at: string | null; encoding: string;
  };
  assert.equal(f1.status, 'ok');
  assert.equal(f1.parse_error, null);
  assert.equal(f1.failed_at, null);
  assert.ok(f1.encoding);

  db.prepare("update book_file set status = 'parse_failed', parse_error = '旧错误', failed_at = datetime('now') where book_id = ?").run(bookId);
  await applyRule(db, bookId, '^@@@');
  const f2 = db.prepare('select status, parse_error, failed_at from book_file where book_id = ?').get(bookId) as {
    status: string; parse_error: string | null; failed_at: string | null;
  };
  assert.equal(f2.status, 'ok');
  assert.equal(f2.parse_error, null);
  assert.equal(f2.failed_at, null);
});


