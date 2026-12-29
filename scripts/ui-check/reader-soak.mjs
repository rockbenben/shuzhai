// 混合压力测试。只用 make-testlib 的两本样本，写入它们的阅读进度。
import assert from 'node:assert/strict';
import { rpc } from './cdp.mjs';
import { long, short, ev, wait, send, close, reload, until, original, button, mode, open, exit, saved } from './reader-session.mjs';

const start = Date.now();
const box = "document.querySelector('.reader-body')";
const index = "Number(document.querySelector('.foot-range')?.value)";
const elapsed = () => Math.round((Date.now() - start) / 1000);
const report = data => console.log(JSON.stringify({ seconds: elapsed(), ...data }));
const top = () => ev(box + '.scrollTop');
async function auto() {
  const before = await top();
  await button('.reader-tools button', '自动滚');
  await wait(1100);
  await button('.scroll-dock button', '暂停');
  const paused = await top();
  assert.ok(paused > before, '自动滚动没有前进');
  await wait(180);
  assert.equal(await top(), paused, '暂停后移动');
  await button('.scroll-dock button', '收起');
}
async function sample(phase, round) {
  const timing = await ev('window.soakFrames.splice(0)');
  await send('HeapProfiler.collectGarbage');
  const { usedSize } = (await send('Runtime.getHeapUsage')).result;
  const { nodes, jsEventListeners } = (await send('Memory.getDOMCounters')).result;
  const [articles, paragraphs] = await ev("[document.querySelectorAll('article').length,document.querySelectorAll('.reader-text p').length]");
  timing.sort((a,b) => a-b);
  report({ phase, round, articles, paragraphs, heapMiB: +(usedSize / 1048576).toFixed(2), nodes, jsEventListeners,
    frames: timing.length, p99: timing[Math.floor(timing.length * .99)], max: timing.at(-1), over100: timing.filter(t => t > 100).length });
  await ev('window.soakFrames.length = 0');
}
async function checkPosition(offset, paged) {
  const rect = await ev(`(() => {
    // 先量外框，直接读取段落位置会触发屏外排版，掩盖切回后高度归零。
    if (document.querySelector('.reader-body:not(.page-mode)') &&
        [...document.querySelectorAll('.reader-block')].some(b => !b.offsetHeight)) return 'collapse';
    const p = document.querySelector('p[data-offset="${offset}"]');
    const b = ${box}.getBoundingClientRect();
    if (!p) return null;
    const r = p.getBoundingClientRect();
    return [Math.round(r.top-b.top),Math.round(r.bottom-b.top),
      [...p.getClientRects()].some(c => c.left < b.right && c.right > b.left && c.top < b.bottom && c.bottom > b.top)];
  })()`);
  assert.ok(Array.isArray(rect) && rect[2] && (paged || Math.abs(rect[0]) < 20), '目标段落未显示 ' + JSON.stringify({offset,paged,rect}));
}
async function advance(steps) {
  const result = await ev(`(async () => {
    const b = ${box};
    const retries = [];
    for (let i = 0; i < ${steps}; i++) {
      const prev = b.scrollTop;
      b.scrollBy(0, Math.floor(b.clientHeight * .66));
      await new Promise(r => setTimeout(r, 85));
      if (Math.abs(b.scrollTop-prev) < 1) {
        const t = performance.now();
        const chapter = Number(document.querySelector('.foot-range').value);
        const remaining = b.scrollHeight - b.clientHeight - b.scrollTop;
        for (let j=0; j<10 && Math.abs(b.scrollTop-prev)<1; j++) {
          b.scrollBy(0,Math.floor(b.clientHeight*.66));
          await new Promise(r=>setTimeout(r,100));
        }
        retries.push({i,chapter,remaining,delay:Math.round(performance.now()-t)});
        if (Math.abs(b.scrollTop-prev)<1) return {steps:i,retries};
      }
    }
    return {steps:${steps},retries};
  })()`);
  if (result.retries?.length) report(result);
  assert.equal(result.steps, steps, '正文滚动停滞');
}
try {
  await send('Emulation.setDeviceMetricsOverride', {width:1186,height:763,deviceScaleFactor:1,mobile:false});
  await ev("localStorage.setItem('novel.read-settings',JSON.stringify({mode:'scroll',autoScroll:80}))");
  for (const book of [long, short]) await rpc('reading.save', { bookId: book.id, chapterIdx: 0, charOffset: 0 });
  await reload();
  await until("!!document.querySelector('.nav-item')", '测试就绪');
  await ev(`(() => {
    window.soakFrames = [];
    let last = performance.now();
    requestAnimationFrame(function frame(t) {
      window.soakFrames.push(Math.round(t-last));
      last = t;
      requestAnimationFrame(frame);
    });
  })()`);
  await open(long);
  const text = (await rpc('chapter.read',{bookId:long.id,idx:0})).r.text;
  const body = text.slice(text.indexOf('\n'));
  let previous = 0;
  for (let i=1; i<=10; i++) {
    await advance(20);
    await auto();
    await wait(780);
    const [chapter, offset] = await saved(long);
    const anchor = await ev(`(() => {
      const p = document.querySelector('p[data-offset="${offset}"]');
      if (!p) return null;
      const box = ${box};
      const y = box.getBoundingClientRect().top + box.clientTop;
      const r = p.getBoundingClientRect();
      const prev = p.previousElementSibling ?? p.parentElement.previousElementSibling?.lastElementChild;
      // 段间空白时应保存下一段，而不是已完全离开视口的前一段。
      const priorBottom = prev?.getBoundingClientRect().bottom;
      return { top: r.top-y, bottom: r.bottom-y, priorBottom: priorBottom == null ? null : priorBottom-y };
    })()`);
    assert.ok(anchor && anchor.bottom > 0 &&
      (anchor.top <= 5 || (anchor.priorBottom !== null && anchor.priorBottom <= 0 && anchor.top < 20)),
    '滚动存档应是顶部可见段落或段间空白后的首段 ' + JSON.stringify({offset, anchor}));
    assert.equal(chapter, 0);
    assert.ok(offset > previous, '长章进度未前进');
    previous = offset;
    const han = body.slice(0,offset).match(/\p{Script=Han}/gu).length;
    await mode('左右翻');
    const page = await ev("parseInt(document.querySelector('.pager-n').textContent)");
    assert.ok(page > 1);
    const paged = await saved(long);
    await checkPosition(offset, true);
    await mode(i % 2 ? '无限下滑' : '按章');
    await wait(300);
    const back = await saved(long);
    await checkPosition(offset, false);
    report({ offset, han, page, paged, back });
    assert.deepEqual(paged, [chapter, offset], '切到分页丢位置');
    assert.deepEqual(back, [chapter, offset], '切回滚动丢位置');
    await sample('long', i);
    if (i % 4 === 0) {
      await exit();
      await open(long);
      await until(`[...document.querySelectorAll('p[data-offset]')].some(p=>Number(p.dataset.offset)===${offset} &&
        Math.abs(p.getBoundingClientRect().top-${box}.getBoundingClientRect().top)<20)`, '重开长章恢复可见段落', 5000);
    }
  }
  assert.ok(body.slice(0,previous).match(/\p{Script=Han}/gu).length >= 54000);
  await exit();
  await sample('shelf', 0);
  await open(short);
  for (let i=1; i<=8; i++) {
    await mode('无限下滑');
    await advance(60);
    const current = await ev(index);
    report({ cycle: i, reached: current });
    assert.ok(current > 10 && current < 56);
    await mode('按章');
    assert.equal(await ev(index), current);
    for (let n=1;n<=3;n++) {
      await button('.reader-foot > button','下一章');
      await until(`!!document.querySelector('article[data-chapter="${current+n}"] p')`, '按章切换');
    }
    await auto();
    await mode('左右翻');
    await button('.reader-foot > button','下一页');
    await mode('按章');
    await sample('short',i);
    const before = await saved(short);
    assert.equal(before[0], current+3);
    await exit();
    assert.deepEqual(await saved(short),before);
    await sample('shelf',i);
    await open(short);
    assert.equal(await ev(index),before[0]);
    await ev(`(() => {
      const bar = document.querySelector('.foot-range');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(bar,'0');
      bar.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await wait(80);
    await ev("document.querySelector('.foot-range').dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
    await until(index+'===0','返回第一章');
    await wait(700);
  }
  report({ passed: true });
} finally {
  await ev(original === null ? "localStorage.removeItem('novel.read-settings')" :
    `localStorage.setItem('novel.read-settings', ${JSON.stringify(original)})`);
  await send('Emulation.clearDeviceMetricsOverride');
  await reload();
  close();
}
