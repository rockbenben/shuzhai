// 先用 scripts/bench.mjs snapshot、launch，再 node scripts/bench/reader.mjs。
// 只在封存副本上打开书、修改进度。打印量级和耗时，不输出书名、路径或正文。
import assert from 'node:assert/strict';
import { openReadonly } from '../../src/core/db.ts';
import { chapterBody } from '../../src/core/reader.ts';
import { splitParagraphs } from '../../src/core/paragraphs.ts';
import { assertSnapshotReady, snapshotDbPath, userDataDir } from './snapshot.mjs';
import { connect, make等待 } from '../ui-check/cdp.mjs';

assertSnapshotReady(userDataDir());
process.env.SHUZHAI_BIG = '1';
const { close, ev, reload, send, wait } = await connect();
const until = make等待(ev, wait);
const db = openReadonly(snapshotDbPath());

async function check(expression) {
  const value = await ev(expression);
  if (typeof value === 'string' && value.startsWith('ERR ')) throw Error(value);
  return value;
}

async function measure({ bookId, idx, bytes, chapters }, mode, offset) {
  const params = { bookId, chapterIdx: idx, charOffset: offset };
  await check(`localStorage.setItem('novel.read-settings', JSON.stringify({mode:'${mode}'}))`);
  await check(`window.novel.rpc('reading.save',${JSON.stringify(params)})`);
  await reload();
  const card = `.book[data-book-id="${bookId}"] .book-art`;
  await until(`!!document.querySelector('${card}')`, '样本书卡');
  const selector = `article[data-chapter="${idx}"] p[data-offset${offset ? '="' + offset + '"' : ''}]`;
  const open = await check(`(async () => {
    const frame = () => new Promise(requestAnimationFrame);
    const start = performance.now();
    document.querySelector('${card}').click();
    while (!document.querySelector('${selector}')) {
      if (performance.now() - start > 30000) throw Error('目标段未挂载');
      await frame();
    }
    await frame();
    return Math.round(performance.now() - start);
  })()`);
  await wait(1000);
  const result = await check(`(async () => {
    const box = document.querySelector('.reader-body');
    const article = box.querySelector('article');
    const target = box.querySelector('${selector}').getBoundingClientRect();
    const view = box.getBoundingClientRect();
    const times = [];
    const visible = target.top < view.bottom && target.bottom > view.top &&
      target.left < view.right && target.right > view.left;
    if ('${mode}' === 'flow') {
      for (let i=0; i<30; i++) {
        const start = performance.now();
        const old = box.scrollTop;
        box.scrollTop += 100;
        await new Promise(requestAnimationFrame);
        if (old === box.scrollTop) throw Error('没有滚动');
        times.push(performance.now() - start);
      }
    } else if ('${mode}' === 'page') {
      for (let i=0; i<10; i++) {
        const old = article.style.transform;
        const start = performance.now();
        document.querySelector('.reader-foot button:last-child').click();
        while (old === article.style.transform) {
          if (performance.now() - start > 3000) throw Error('翻页未生效');
          await new Promise(requestAnimationFrame);
        }
        await new Promise(requestAnimationFrame);
        times.push(performance.now() - start);
      }
    }
    return {visible, times, paragraphs: article.querySelectorAll('p[data-offset]').length};
  })()`);
  assert.ok(result.visible, '目标段未进入视口');
  const times = result.times.sort((a,b) => a-b);
  const heap = (await send('Runtime.getHeapUsage')).result.usedSize;
  console.log({ mode, bytes, chapters, offset, openMs: open, mounted: result.paragraphs,
    heapMiB: Math.round(heap / 1048576), samples: times.length,
    medianMs: times.length ? Math.round(times[Math.floor(times.length / 2)]) : null });
  await wait(900);
}

try {
  const seal = db.prepare("select value from app_setting where key='perf.snapshot'").get().value;
  assert.equal(await check("window.novel.rpc('setting.get',{key:'perf.snapshot'})"), seal);
  await send('Page.bringToFront');
  const from = `from book_file f join chapter c on c.file_id=f.id
    where f.is_primary=1 and f.status='ok' and ifnull(f.excluded,0)=0 and lower(f.path) like '%.txt'`;
  const sample = order => db.prepare(`select f.book_id bookId, c.idx, f.size bytes, f.chapter_count chapters
    ${from} ${order} limit 1`).get();
  const largest = sample('and c.idx=0 order by f.size desc');
  const most = sample('and c.idx=0 order by f.chapter_count desc');
  const long = sample('order by c.length desc');
  assert.ok(largest && most && long, '没有可读的 TXT 样本');
  await measure(largest, 'scroll', 0);
  if (most.bookId !== largest.bookId) await measure(most, 'scroll', 0);
  const text = await check(`window.novel.rpc('chapter.read',{bookId:${long.bookId},idx:${long.idx}})`);
  const paras = splitParagraphs(chapterBody(text));
  const offset = paras[Math.min(30000, Math.floor(paras.length * .85))]?.offset;
  assert.ok(offset > 0, '最长章没有可用的续读目标');
  for (const mode of ['page', 'flow']) await measure(long, mode, offset);
} finally {
  db.close();
  close();
}
