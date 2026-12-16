import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, SCHEMA_VERSION } from './db.ts';
import { replaceChapterIndex } from './scan.ts';
import { backfillHealth } from './chapter-health.ts';
import { suspiciousSplits } from './health.ts';

/** 直接往库里塞章节记录——这个体检**只看库里的数据**，不读正文，所以不用造文件 */
function seed(db: ReturnType<typeof openDb>, title: string, chapters: Array<[string, number]>) {
  const bookId = Number(db.prepare('insert into book(title) values(?)').run(title).lastInsertRowid);
  const fileId = Number(
    db.prepare(`insert into book_file(book_id, path, size, mtime, is_primary, chapter_count, status)
                values(?,?,?,1,1,?, 'ok')`)
      .run(bookId, `C:/x/${title}.txt`, 999, chapters.length).lastInsertRowid,
  );
  chapters.forEach(([t, len], i) => {
    db.prepare('insert into chapter(file_id, idx, title, offset, length) values(?,?,?,?,?)')
      .run(fileId, i, t, i * 1000, len);
  });
  return bookId;
}

test('提交与回滚同时覆盖章节和体检摘要，旧版重写目录后让摘要失效', async () => {
  const db = openDb(':memory:');
  try {
    const id = seed(db, '初始', []);
    const replace = (length: number, save?: () => void) => replaceChapterIndex(db, id, {
      encoding: 'utf-8', words: 100,
      chapters: Array.from({ length: 10 }, (_, index) => ({
        index, title: String(index >> 1), offset: index * 200, length: index % 2 ? 200 : length,
      })),
    }, save);
    replace(199);
    const row = () => db.prepare('select * from chapter_health').get();
    const before = row();
    assert.equal(before?.duplicate_count, 5);
    assert.equal((await suspiciousSplits(db))[0].kind, 'repeated');
    assert.throws(() => replace(200, () => { throw Error('中断'); }), /中断/);
    assert.deepEqual(row(), before);
    assert.equal(db.prepare('select min(length) n from chapter').get()?.n, 199);
    replace(200);
    assert.equal(row()?.small_count, 0);
    assert.deepEqual(await suspiciousSplits(db), []);
    db.exec("update book_file set parsed_at = datetime('now')");
    assert.equal(row(), undefined);
  } finally { db.close(); }
});

test('旧库迁移、补建中断和重开：异常明细、同分顺序与旧查询一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-upgrade-'));
  const path = join(dir, 'library.db');
  let db = openDb(path);
  try {
    db.exec(`drop trigger invalidate_chapter_health; drop index idx_health_candidates;
      drop table chapter_health; pragma user_version = ${SCHEMA_VERSION - 1}`);
    const kinds = ['短', '重复', '两类', '正常', '刚好一成', '屏蔽', '缺失', '从属'];
    for (let i = 0; i < 240; i++) {
      const kind = kinds[i % kinds.length];
      const rows: Array<[string, number]> = Array.from({ length: kind === '刚好一成' ? 30 : 10 }, (_, j) => [
        String(j >> 1),
        kind === '正常' || (kind === '重复' && j % 2) ||
          (kind === '刚好一成' && (j >= 6 || j % 2)) ? 200 : 199,
      ]);
      if (kind === '短') rows.forEach((r, j) => { r[0] = String(j); });
      const id = seed(db, kind + i, rows);
      if (kind === '屏蔽') db.prepare('update book_file set excluded=1 where id=?').run(id);
      if (kind === '缺失') db.prepare("update book_file set status='missing' where id=?").run(id);
      if (kind === '从属') db.prepare('update book_file set is_primary=0 where id=?').run(id);
    }
    const expected = await suspiciousSplits(db);
    assert.equal(expected.length, 90);
    assert.equal(expected.filter(x => x.kind === 'repeated').length, 30);
    db.close();
    db = openDb(path);
    await assert.rejects(backfillHealth(db, async () => { throw Error('退出'); }), /退出/);
    assert.deepEqual(await suspiciousSplits(db), expected);
    db.close();
    db = openDb(path);
    await backfillHealth(db);
    assert.equal(db.prepare('select count(*) n from chapter_health').get()?.n, 240);
    assert.deepEqual(await suspiciousSplits(db), expected);
    db.exec("update chapter_health set small_count=0, duplicate_count=0, rule_version='旧' where file_id=1");
    assert.deepEqual(await suspiciousSplits(db), expected);
    await backfillHealth(db);
    db.exec("update book set title='改名' where id=1; update book_file set chapter_count=100 where id=2");
    const after = await suspiciousSplits(db, { fullScan: true });
    assert.equal(after.length, 89);
    assert.deepEqual(await suspiciousSplits(db), after);
    db.exec('update book_file set book_id=1 where id=2');
    assert.deepEqual(await suspiciousSplits(db), await suspiciousSplits(db, { fullScan: true }));
    db.exec('delete from book where id=1');
    assert.equal(db.prepare('select count(*) n from chapter_health').get()?.n, 238);
    const remaining = await suspiciousSplits(db, { fullScan: true });
    db.exec('drop table chapter');
    assert.deepEqual(await suspiciousSplits(db), remaining, '摘要完整时不访问章节明细');
  } finally {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('大半的章只有几十字节 → 报「切碎了」', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const db = openDb(join(dir, 'l.db'));
  // 8 章里 6 章是碎的：正文里的选项行被当成了标题
  seed(db, '被切碎的', [
    ['【1、选项】', 30], ['【2、选项】', 28], ['【3、选项】', 33], ['【4、选项】', 25],
    ['【5、选项】', 31], ['【6、选项】', 29], ['第一章 真的', 8000], ['第二章 也真', 9000],
  ]);
  // 控制组：正常的书一本都不该被报出来
  seed(db, '正常的', Array.from({ length: 20 }, (_, i) => [`第${i + 1}章`, 6000] as [string, number]));

  const bad = await suspiciousSplits(db);
  assert.equal(bad.length, 1, '正常的书不该被报出来');
  assert.equal(bad[0].title, '被切碎的');
  assert.equal(bad[0].kind, 'tiny');
  assert.match(bad[0].detail, /6 章不到 200 字节/);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('标题行写了两遍 → 报「重复」，而且不和「切碎」重复报', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const db = openDb(join(dir, 'l.db'));
  try {
    // 只重复、不算碎：10 章里 5 章是空壳，`small * 2 > count` 是 10 > 10 = false
    const rows: Array<[string, number]> = [];
    for (let i = 1; i <= 5; i++) { rows.push([`第${i}章`, 40]); rows.push([`第${i}章`, 7000]); }
    seed(db, '标题两遍的', rows);
    const bad = await suspiciousSplits(db);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].kind, 'repeated');
    assert.match(bad[0].detail, /5 处标题重复/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('两类都中的书只报一条——重新解析一次就都处理了', async () => {
  // **上一版这条测试是假的**：夹具只中了「重复」那一类，`tiny` 是空的、
  // `seen` 也是空的，于是把去重那一行整个删掉测试照样绿。
  // 要真走到去重，夹具必须**两条判据都中**。
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const db = openDb(join(dir, 'l.db'));
  try {
    const rows: Array<[string, number]> = [];
    // 6 组「空壳 + 空壳」：12 章全部短于 200（中 tiny），且 6 处同名紧邻（中 repeated）
    for (let i = 1; i <= 6; i++) { rows.push([`第${i}章`, 40]); rows.push([`第${i}章`, 60]); }
    seed(db, '两类都中的', rows);
    const bad = await suspiciousSplits(db);
    assert.equal(bad.length, 1, '同一本书不该报两条——那会让人以为有两个问题');
    assert.equal(bad[0].kind, 'tiny', '两类都中时报更严重的那一类');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('同名但隔着一整章正文的不算重复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const db = openDb(join(dir, 'l.db'));
  try {
    seed(db, '真有同名章', [['楔子', 5000], ['楔子', 5000], ['楔子', 5000], ['楔子', 5000]]);
    assert.deepEqual(await suspiciousSplits(db), [], '前一章有五千字节，不是空壳');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('屏蔽掉的、文件已经不在的，都不报', async () => {
  // 屏蔽的书在书架上根本看不到，报出来等于让人去修一本不存在的书；
  // 文件缺失的书重解析会把 `missing` 改写成 `parse_failed`，
  // 「需要处理」那一档和 `library.repair` 正是靠 missing 认出它们的
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const db = openDb(join(dir, 'l.db'));
  try {
    const tiny: Array<[string, number]> = Array.from({ length: 10 }, (_, i) => [`第${i}章`, 30]);
    const a = seed(db, '被屏蔽的', tiny);
    const b = seed(db, '文件没了的', tiny);
    db.prepare('update book_file set excluded = 1 where book_id = ?').run(a);
    db.prepare("update book_file set status = 'missing' where book_id = ?").run(b);
    assert.deepEqual(await suspiciousSplits(db), []);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('章数用真实行数算，不信 chapter_count 那一列', async () => {
  // 那一列是去规范化的，两边对不上时这个比例会悄悄失效——
  // 实测把它写成 100 而实际 10 章，整本书从报告里消失
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const db = openDb(join(dir, 'l.db'));
  try {
    const id = seed(db, '列写歪了的', Array.from({ length: 10 }, (_, i) => [`第${i}章`, 30] as [string, number]));
    db.prepare('update book_file set chapter_count = 100 where book_id = ?').run(id);
    assert.equal((await suspiciousSplits(db)).length, 1, 'chapter_count 不可信，要按真实行数算');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('分块只切执行方式：chunkSize=1 时结果一致，而且每块之间真的让出事件循环', async () => {
  // 体检曾经是一条 4–5 秒的同步大查询，堵死主进程：扫描通知刚弹出时点「去处理」
  // 像死机。分块之后块间必须有一次让出，前台 RPC 才能插进来。
  const dir = mkdtempSync(join(tmpdir(), 'health-'));
  const db = openDb(join(dir, 'l.db'));
  try {
    // 3 本候选：tiny / repeated / 干净 各一，且三类的书 id 落在不同块
    seed(db, '被切碎的', Array.from({ length: 8 }, (_, i) => [`【${i + 1}】`, 30] as [string, number]));
    const repRows: Array<[string, number]> = [];
    for (let i = 1; i <= 5; i++) { repRows.push([`第${i}章`, 40]); repRows.push([`第${i}章`, 7000]); }
    seed(db, '标题两遍的', repRows);
    seed(db, '正常的', Array.from({ length: 20 }, (_, i) => [`第${i + 1}章`, 6000] as [string, number]));

    const whole = await suspiciousSplits(db);
    let yields = 0;
    const chunked = await suspiciousSplits(db, { chunkSize: 1, yield: () => { yields++; } });
    assert.deepEqual(
      chunked.map((x) => [x.bookId, x.kind]).sort(),
      whole.map((x) => [x.bookId, x.kind]).sort(),
      '分块和整条查询的命中必须一致',
    );
    assert.equal(chunked.length, 2);
    assert.ok(yields >= 2, `3 本候选按 1 本一块至少让两次，实际 ${yields} 次`);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
