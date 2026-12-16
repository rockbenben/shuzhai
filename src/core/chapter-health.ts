import type { DatabaseSync } from 'node:sqlite';
import { MIN_MEDIAN_CHAPTER_BYTES as limit, type Chapter } from './chapter.ts';

// 调整相邻判据时递增前缀。短章阈值变更自动使旧摘要失效。
export const HEALTH_VERSION = `1/${limit}`;

export function healthCounter() {
  let prev: Chapter | undefined;
  return {
    count: 0, small: 0, dups: 0, ordered: true,
    add(c: Chapter) {
      if (c.length < limit) this.small++;
      if (prev && prev.index + 1 === c.index && prev.length < limit && prev.title === c.title) this.dups++;
      if (prev && prev.index >= c.index) this.ordered = false;
      this.count++;
      prev = c;
    },
  };
}

const write = 'insert or replace into chapter_health(file_id, chapter_count, small_count, duplicate_count, rule_version) values(?,?,?,?,?)';

export function saveHealth(db: DatabaseSync, id: number, stats: ReturnType<typeof healthCounter>) {
  // 乱序或重号的旧目录必须按 idx 关联，不能用遍历时的上一行。
  if (!stats.ordered) return rebuilder(db)(id);
  db.prepare(write).run(id, stats.count, stats.small, stats.dups, HEALTH_VERSION);
}

function rebuilder(db: DatabaseSync) {
  const counts = db.prepare('select count(*) n, count(*) filter(where length < ?) s from chapter where file_id = ?');
  const repeated = db.prepare(`select count(*) d from chapter p
    join chapter c on c.file_id = p.file_id and c.idx = p.idx + 1
    where p.file_id = ? and p.length < ? and p.title = c.title`);
  const save = db.prepare(write);
  return (id: number) => {
    const { n, s } = counts.get(limit, id)!;
    save.run(id, n, s, s ? repeated.get(id, limit)!.d : 0, HEALTH_VERSION);
  };
}

/** 每批独立提交，退出后自动续算。让出期间可能删书或重解析，下一批重新选取。 */
export async function backfillHealth(db: DatabaseSync, pause = () => new Promise<void>(resolve => setImmediate(resolve))) {
  const pending = db.prepare(`select f.id from book_file f left join chapter_health h on h.file_id = f.id
    where f.id > ? and h.rule_version is not ? order by f.id limit 100`);
  const rebuild = rebuilder(db);
  let cursor = Number.MIN_SAFE_INTEGER;
  while (db.isOpen) {
    const rows = pending.all(cursor, HEALTH_VERSION);
    if (!rows.length) return;
    db.exec('begin immediate');
    try {
      const start = performance.now();
      for (const row of rows) {
        cursor = row.id as number;
        rebuild(cursor);
        if (performance.now() - start >= 6) break;
      }
      db.exec('commit');
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
    await pause();
  }
}
