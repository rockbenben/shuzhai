import type { DatabaseSync } from 'node:sqlite';
import { getSetting, setSetting } from './db.ts';

const STARTED = 'readingStats.since';
const DAY_MS_LIMIT = 26 * 60 * 60 * 1000;

export interface ReadingDay {
  sessionId: string;
  day: string;
  durationMs: number;
}

export interface ReadingStatsReport {
  since: string | null;
  durationMs: number;
  readingDays: number;
  periods: Array<{ date: string; durationMs: number }>;
  books: Array<{ id: number; title: string; author: string | null; durationMs: number }>;
}

export function validReadingDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

export function rememberReadingStatsStart(db: DatabaseSync, day: unknown): void {
  const current = getSetting(db, STARTED);
  if (validReadingDay(day) && (!current || day < current)) setSetting(db, STARTED, day);
}

export function readingStatsStart(db: DatabaseSync): string | null {
  return getSetting(db, STARTED) ?? null;
}

export function readingDaysForBook(db: DatabaseSync, bookId: number): ReadingDay[] {
  return db.prepare(`select session_id as sessionId, day, duration_ms as durationMs
    from reading_stats_day where book_id = ? order by day, session_id`).all(bookId) as unknown as ReadingDay[];
}

export function saveReadingDays(db: DatabaseSync, bookId: number, rows: unknown): number {
  if (!Array.isArray(rows)) return rows === undefined ? 0 : 1;
  const put = db.prepare(`insert into reading_stats_day(session_id, day, book_id, duration_ms)
    values(?, ?, coalesce((select book_id from reading_stats_day where session_id = ? limit 1), ?), ?)
    on conflict(session_id, day) do update set
    duration_ms = max(reading_stats_day.duration_ms, excluded.duration_ms)`);
  let invalid = 0;
  for (const row of rows) {
    if (typeof row?.sessionId !== 'string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.sessionId) ||
        !validReadingDay(row.day) || !Number.isInteger(row.durationMs) ||
        row.durationMs <= 0 || row.durationMs > DAY_MS_LIMIT) {
      invalid++;
      continue;
    }
    // 版本合并后恢复旧备份时，已存在的记录继续归当前书。
    put.run(row.sessionId, row.day, row.sessionId, bookId, row.durationMs);
  }
  return invalid;
}

export function readingStats(db: DatabaseSync, { start, end, bookId, monthly }: {
  start?: string; end?: string; bookId?: number; monthly?: boolean;
}): ReadingStatsReport {
  const where = 'where day >= ? and day < ? and (? is null or d.book_id = ?)';
  const params = [start ?? '0000-01-01', end ?? '9999-12-31', bookId ?? null, bookId ?? null] as const;
  const period = monthly ? 'substr(day, 1, 7)' : 'day';
  const periods = db.prepare(`select ${period} as date, sum(duration_ms) as durationMs,
    count(distinct day) as days from reading_stats_day d ${where} group by date order by date`)
    .all(...params) as unknown as Array<ReadingStatsReport['periods'][number] & { days: number }>;
  const books = db.prepare(`select b.id, b.title, b.author, sum(d.duration_ms) as durationMs
    from reading_stats_day d join book b on b.id = d.book_id ${where}
    group by b.id order by durationMs desc, b.id`).all(...params) as unknown as ReadingStatsReport['books'];
  return {
    since: readingStatsStart(db),
    durationMs: periods.reduce((total, r) => total + r.durationMs, 0),
    readingDays: periods.reduce((total, r) => total + r.days, 0),
    periods: periods.map(({ date, durationMs }) => ({ date, durationMs })),
    books,
  };
}

export function findReadingStatsBooks(db: DatabaseSync, search: string) {
  return db.prepare(`select id, title, author from book
    where instr(lower(title), lower(?)) > 0 or instr(lower(ifnull(author, '')), lower(?)) > 0
    order by title collate nocase, id limit 30`).all(search, search);
}
