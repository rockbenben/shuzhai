import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { exportBackup, importBackup, linkManually } from './backup.ts';
import { openDb } from './db.ts';
import { bookHasUserData } from './library.ts';
import { ReadingClock } from './reading-clock.ts';
import { readingDaysForBook, readingStats, rememberReadingStatsStart, saveReadingDays } from './reading-statistics.ts';
import { mergeBooks } from './versions.ts';

test('午夜拆开、失焦截断、重复焦点不续时，超时后的翻页从当下恢复', () => {
  const clock = new ReadingClock(randomUUID(), 60_000);
  const start = +new Date(2025, 11, 31, 23, 59, 30);
  const at = (offset: number) => ({ wall: start + offset * 1000, elapsed: offset * 1000 });
  clock.setForeground(true, at(0));
  clock.setForeground(true, at(20));
  clock.activity(at(29));
  clock.setForeground(false, at(37));
  clock.activity(at(60));
  clock.setForeground(true, at(75));
  clock.setForeground(true, at(100));
  assert.deepEqual(clock.snapshot(at(225)).map(({ day, durationMs }) => [day, durationMs]),
    [['2025-12-31', 30_000], ['2026-01-01', 67_000]]);
  clock.activity(at(225));
  clock.setForeground(false, at(230));
  assert.equal(clock.snapshot(at(260))[1].durationMs, 72_000);
});

test('日、月、年和单本累计对账，旧备份与重复恢复保持最新的会话快照', () => {
  const db = openDb(':memory:');
  const restored = openDb(':memory:');
  try {
    const a = Number(db.prepare("insert into book(title) values('甲')").run().lastInsertRowid);
    const b = Number(db.prepare("insert into book(title) values('乙')").run().lastInsertRowid);
    const id = randomUUID();
    const date = '2025-12-31';
    rememberReadingStatsStart(db, date);
    saveReadingDays(db, a, [{ sessionId: id, day: date, durationMs: 20 * 60_000 }]);
    const old = JSON.parse(JSON.stringify(exportBackup(db)));
    saveReadingDays(db, a, [
      { sessionId: id, day: date, durationMs: 25 * 60_000 },
      { sessionId: id, day: '2026-01-01', durationMs: 30_000 },
    ]);
    saveReadingDays(db, b, [{ sessionId: randomUUID(), day: date, durationMs: 10 * 60_000 }]);
    const report = () => readingStats(db, {});
    const done = report();
    for (let i = 0; i < 2; i++) importBackup(db, old);
    assert.deepEqual(report(), done);
    assert.equal(report().since, date);
    assert.equal(report().readingDays, 2);
    assert.equal(readingStats(db, { start: date, end: '2026-01-01' }).durationMs, 2_100_000);
    assert.equal(readingStats(db, { start: '2025-12-01', end: '2026-01-01' }).durationMs, 2_100_000);
    assert.deepEqual(readingStats(db, { monthly: true }).periods.map((r) => r.date), ['2025-12', '2026-01']);
    assert.equal(readingStats(db, { start: '2026-01-01', end: '2027-01-01', bookId: a, monthly: true }).durationMs, 30_000);
    assert.equal(readingStats(db, { bookId: a }).durationMs, 1_530_000);
    assert.ok(bookHasUserData(db, a));
    const fresh = JSON.parse(JSON.stringify(exportBackup(db)));
    importBackup(restored, fresh);
    importBackup(restored, fresh);
    assert.deepEqual(readingStats(restored, {}), done);
    const bInRestored = restored.prepare("select id from book where title='乙'").get()!.id as number;
    linkManually(restored, old.books[0], bInRestored);
    assert.deepEqual(readingStats(restored, {}), done);
  } finally {
    db.close();
    restored.close();
  }
});

test('版本合并保留所有统计日期和标识，重放旧卷快照仍归合并后的书', () => {
  const db = openDb(':memory:');
  try {
    const a = Number(db.prepare("insert into book(title, author) values('同一本','作者')").run().lastInsertRowid);
    const b = Number(db.prepare("insert into book(title, author) values('同一本','作者')").run().lastInsertRowid);
    const day = '2026-01-01';
    const newer = { sessionId: randomUUID(), day, durationMs: 15_000 };
    saveReadingDays(db, a, [{ sessionId: randomUUID(), day, durationMs: 20_000 }]);
    saveReadingDays(db, b, [newer]);
    const { keptBookId } = mergeBooks(db, [a, b]);
    assert.equal(readingStats(db, { bookId: keptBookId }).durationMs, 35_000);
    assert.equal(readingDaysForBook(db, keptBookId).length, 2);
    saveReadingDays(db, keptBookId, [{ ...newer, durationMs: 5_000 }]);
    assert.equal(readingStats(db, {}).durationMs, 35_000);
  } finally { db.close(); }
});
