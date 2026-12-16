// node scripts/bench/health.mjs。只读源库，只在本次创建的 SQLite 在线备份里迁移和写摘要。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { openDb, openReadonly } from '../../src/core/db.ts';
import { backfillHealth, healthCounter, saveHealth } from '../../src/core/chapter-health.ts';
import { suspiciousSplits } from '../../src/core/health.ts';

const now = () => performance.now();
function usedBytes(db) {
  const value = name => db.prepare('pragma ' + name).get()[name];
  return (value('page_count') - value('freelist_count')) * value('page_size');
}
function stats(samples) {
  samples.sort((a, b) => a - b);
  const at = p => +samples[Math.ceil(samples.length * p) - 1].toFixed(2);
  return { n: samples.length, median: at(.5), p95: at(.95), max: at(1) };
}

async function measure(db) {
  db.exec('delete from chapter_health');
  const start = now(), blocks = [];
  let prev = start;
  await backfillHealth(db, async () => {
    blocks.push(now() - prev);
    await new Promise(resolve => setImmediate(resolve));
    prev = now();
  });
  console.log('backfill ms', Math.round(now() - start), stats(blocks),
    db.prepare('select count(*) files, sum(chapter_count) chapters from chapter_health').get());
  const files = db.prepare(`select f.id from book_file f join chapter_health h on h.file_id=f.id
    where f.is_primary=1 and f.status='ok' and ifnull(f.excluded,0)=0
    order by h.chapter_count desc limit 20`).all();
  assert.equal(files.length, 20, '需要至少 20 本候选书');
  const chapters = db.prepare('select idx as "index", title, length from chapter where file_id=? order by idx');
  const data = files.map(({ id }) => ({ id, rows: chapters.all(id) }));
  console.log('largest / top20 chapters', data[0].rows.length, data.reduce((n, f) => n + f.rows.length, 0));
  const baseline = [];
  let expected;
  for (let i = 0; i < 3; i++) {
    const t = now();
    expected = await suspiciousSplits(db, { fullScan: true });
    baseline.push(now() - t);
    assert.deepEqual(await suspiciousSplits(db), expected);
  }
  console.log('full ms', stats(baseline), 'hits', expected.length);
  // 只量体检增量成本，复用已解析目录。每本单独提交，包含摘要持久化，不含正文解析和章节替换。
  for (const n of [0, 1, 20]) {
    const times = [];
    for (let i = 0; i < 41; i++) {
      const t = now();
      for (const { id, rows } of data.slice(0, n)) {
        const counter = healthCounter();
        for (const row of rows) counter.add(row);
        saveHealth(db, id, counter);
      }
      const result = await suspiciousSplits(db);
      if (i) times.push(now() - t);
      assert.deepEqual(result, expected);
    }
    console.log(n, 'files ms', stats(times), 'speedup', Math.round(stats(baseline).median / stats(times).median));
  }
}

const dir = mkdtempSync(join(tmpdir(), 'shuzhai-health-'));
try {
  const path = join(dir, 'library.db');
  const source = openReadonly(join(process.env.APPDATA, 'shuzhai', 'library.db'));
  try { await backup(source, path); } finally { source.close(); }
  const original = openReadonly(path);
  const before = usedBytes(original);
  original.close();
  const db = openDb(path);
  try {
    await measure(db);
    console.log('net KiB including all pending migrations', (usedBytes(db) - before) / 1024);
  } finally { db.close(); }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
