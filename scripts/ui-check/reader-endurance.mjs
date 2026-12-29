// 用 make-testlib 的长目录连续滚动。只在隔离档案中运行，结束后恢复阅读方式。
import assert from 'node:assert/strict';
import { connect, guardTestLibrary, make等待, rpc } from './cdp.mjs';

await guardTestLibrary();
const book = (await rpc('book.list', { filter: { keyword: '示例书甲乙' } })).r.find(b => b.chapter_count >= 50);
assert.ok(book, '需要 make-testlib 的多章样本');
const rounds = Number(process.env.SHUZHAI_ROUNDS ?? 4);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
const { ev, wait, reload, send, close } = await connect();
const until = make等待(ev, wait);
const settings = await ev("localStorage.getItem('novel.read-settings')");
const box = "document.querySelector('.reader-body')";
const exit = "document.querySelector('.reader-rail button')";
const bookId = book.id;
const card = `document.querySelector('.book[data-book-id="${bookId}"] .book-art')`;
const saved = async () => {
  const b = (await rpc('book.detail', { bookId })).r;
  return [b.chapter_idx, b.char_offset];
};
async function sample(round) {
  await send('HeapProfiler.collectGarbage');
  const { usedSize } = (await send('Runtime.getHeapUsage')).result;
  const { nodes, jsEventListeners } = (await send('Memory.getDOMCounters')).result;
  const visible = await ev("document.querySelectorAll('.reader-text').length");
  console.log({ round, heapMiB: +(usedSize / 1048576).toFixed(2), nodes, jsEventListeners, visible });
  assert.ok(visible <= 12);
}
try {
  await ev("localStorage.setItem('novel.read-settings', JSON.stringify({mode:'flow'}))");
  await reload();
  let last;
  for (let i = 1; i <= rounds; i++) {
    await until('!!' + card, '书架');
    await ev(card + '.click()');
    await until("!!document.querySelector('.reader-text p')", '正文');
    if (last) await until(`document.querySelector('.foot-range')?.value === '${last[0]}'`, '重新打开后恢复章节');
    await ev(`(() => {
      const bar = document.querySelector('.foot-range');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(bar, '0');
      bar.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(80);
    await ev("document.querySelector('.foot-range').dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
    await until(`!!document.querySelector('article[data-chapter="0"]')`, '回到开头');
    await wait(800);
    const data = await ev(`(async () => {
      const started = performance.now(), delays = [], b = ${box};
      for (let j=0; j<100; j++) {
        const t = performance.now();
        b.scrollTop = b.scrollHeight;
        await new Promise(requestAnimationFrame);
        delays.push(performance.now()-t);
        await new Promise(r => setTimeout(r, 200));
        if (Number(b.querySelector('article:last-of-type').dataset.chapter) >= 48) break;
      }
      return [Number(b.querySelector('article:last-of-type').dataset.chapter), Math.round(Math.max(...delays)), Math.round(performance.now()-started)];
    })()`);
    const checkpoint = await saved();
    console.log('尾章、最长帧等待与总时长(ms)、滚动中存档', data, checkpoint);
    assert.ok(checkpoint[0] > 0, '连续滚动应定期保存');
    assert.ok(data[0] >= 48);
    await sample(i);
    const expected = await ev(`(() => {
      const b = ${box};
      const cutoff = b.getBoundingClientRect().top + b.clientTop + 4;
      const article = [...b.querySelectorAll('article')].findLast(a => a.getBoundingClientRect().top <= cutoff);
      const p = [...article.querySelectorAll('p[data-offset]')].findLast(p => p.getBoundingClientRect().top <= cutoff);
      ${exit}.click();
      return [Number(article.dataset.chapter), Number(p?.dataset.offset ?? 0)];
    })()`);
    await until('!!' + card, '退出');
    last = await saved();
    console.log('退出后存档', last);
    assert.deepEqual(last, expected, '立即退出时应保存视口顶部的位置');
    await sample('exit-' + i);
  }
  // 下滑模式直接换章，上一章的延迟存档不能把下一章覆盖掉。
  await ev("localStorage.setItem('novel.read-settings', JSON.stringify({mode:'scroll'}))");
  await rpc('reading.save', { bookId, chapterIdx: 0, charOffset: 0 });
  await reload();
  await until('!!' + card, '切章样本');
  await ev(card + '.click()');
  await until("!!document.querySelector('.reader-text p')", '开始切章');
  const next = "document.querySelector('.reader-foot > button:last-child')";
  for (let chapter = 1; chapter <= 36; chapter++) {
    await ev(`${box}.scrollTop = 180; ${next}.click()`);
    await until(`!!document.querySelector('article[data-chapter="${chapter}"] p')`, '切换到第 ' + (chapter + 1) + ' 章');
  }
  await wait(850);
  assert.deepEqual(await saved(), [36, 0], '旧滚动存档不覆盖新章节');
  await ev(exit + '.click()');
  await until('!!' + card, '退出切章样本');

  // 分页保存有独立的安静期，在到期前退出。
  await ev("localStorage.setItem('novel.read-settings', JSON.stringify({mode:'page',size:32,width:26}))");
  await reload();
  await until('!!' + card, '分页样本');
  await ev(card + '.click()');
  await until("parseInt(document.querySelector('.pager-n')?.textContent.split('/')[1]) > 1", '多页正文');
  await ev(next + '.click()');
  await until("parseInt(document.querySelector('.pager-n')?.textContent) === 2", '第二页');
  await ev(exit + '.click()');
  await until('!!' + card, '退出分页');
  const [idx, offset] = await saved();
  assert.equal(idx, 36);
  assert.ok(offset > 0, '快速退出分页后仍要记录页内进度');
  console.log('✔ 连续切章和分页立即退出', idx, offset);
} finally {
  await ev(settings === null ? "localStorage.removeItem('novel.read-settings')" :
    `localStorage.setItem('novel.read-settings', ${JSON.stringify(settings)})`);
  await reload();
  close();
}
