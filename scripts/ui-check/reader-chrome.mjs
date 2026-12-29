import assert from 'node:assert/strict';
import { LONG_READ } from '../../src/renderer/settings.ts';
import { connect, contrast, guardTestLibrary, make等待, parseColor, rpc, setInput } from './cdp.mjs';

await guardTestLibrary();
const { send, ev, wait, key, reload, close, 拖选 } = await connect();
const until = make等待(ev, wait);
const settings = await ev("localStorage.getItem('novel.read-settings')");
const immersivePreference = await ev("localStorage.getItem('novel.immersive')");
const statusPreference = await ev("localStorage.getItem('novel.immersive-status')");
const controls = '.reader-rail button, .reader-tools button';
const mouse = (type, point) => send('Input.dispatchMouseEvent', {
  type, ...point, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0,
});

async function click(selector, label = '') {
  const point = await ev(`(() => {
    const el = [...document.querySelectorAll('${selector}')].find(b => b.textContent.includes('${label}'));
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return el.contains(document.elementFromPoint(x, y)) && { x, y };
  })()`);
  assert.ok(Number.isFinite(point?.x), `无法点击 ${label || selector}`);
  await mouse('mousePressed', point);
  await mouse('mouseReleased', point);
}

const corner = "getComputedStyle(document.querySelector('.immersive-corner'))";
const hidden = corner + ".opacity === '0' && " + corner + ".pointerEvents === 'none'";
const move = (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });

async function cornerClick(selector) {
  await move(380, 180);
  await move(380, 3);
  await until(corner + ".opacity === '1'", '移到边缘显示按钮');
  await click(selector);
}

async function checkPreferences(format, cover, ready) {
  const open = "document.querySelector('.reader-more')?.offsetHeight > 0";
  const center = async () => {
    await mouse('mousePressed', { x: 380, y: 210 });
    await mouse('mouseReleased', { x: 380, y: 210 });
    await until(open, '禁用边缘后仍能点击中间呼出工具');
  };
  const reopen = async () => {
    await center();
    await click('.reader-rail button', '书架');
    await until("!document.querySelector('.reader')", '纯净模式回书架');
    await until(`!!document.querySelector('${cover}')`, '重新打开书');
    await ev(`document.querySelector('${cover}').click()`);
    await until(`!!document.querySelector('${ready}')`, format + ' 恢复阅读');
    await wait(700);
  };
  const change = async (seconds, remember) => {
    await click('.read-sections button', '阅读');
    await until("!!document.querySelector('.immersive-options')", '纯净模式偏好');
    await ev(`(() => {
      const el = document.querySelector('.immersive-options select');
      el.value = '${seconds}';
      el.dispatchEvent(new Event('change', {bubbles: true}));
    })()`);
    for (const label of ['边缘唤出', '点击两侧翻页', ...(remember ? ['记住上次模式'] : [])]) {
      await click('.immersive-options label', label);
    }
    await click('.read-options-head button', '收起');
    await until("!document.querySelector('.read-options')", '收起设置');
  };
  await change(1, false);
  await reopen();
  await until(hidden, '重开时恢复纯净模式');
  await move(380, 200);
  await move(2, 210);
  await wait(300);
  assert.ok(await ev(hidden), '关闭边缘唤出');
  const pos = format === 'epub' ? "document.querySelector('.epub-container').scrollTop" : "document.querySelector('.reader-body').scrollTop";
  const before = await ev(pos);
  await mouse('mousePressed', { x: 635, y: 210 });
  await mouse('mouseReleased', { x: 635, y: 210 });
  await wait(700);
  assert.equal(await ev(pos), before, format + ' 关闭两侧翻页');
  await center();
  await until(hidden, '一秒后自动隐藏', 2300);
  await center();
  await click('.reader-rail button', '设置');
  await change(3, true);
  await reopen();
  await until("!!document.querySelector('.reader:not(.immersive)')", '关闭记忆后恢复普通模式');
  await click('.reader-rail button', '设置');
  await click('.read-sections button', '阅读');
  await click('.immersive-options label', '记住上次模式');
  await click('.read-options-head button', '收起');
  await click('.reader-rail button', '纯净');
  await until("!!document.querySelector('.immersive-exit')", '纯净模式快捷退出前');
  await key('Escape', 'Escape', 27);
  await until("!!document.querySelector('.reader:not(.immersive)')", 'Esc 恢复普通模式');
  assert.equal(await ev("JSON.parse(localStorage.getItem('novel.immersive')).active"), false);
}

async function checkImmersiveTaps(format) {
  const shown = "document.querySelector('.immersive-tools')?.getAttribute('aria-expanded')";
  const viewport = format === 'epub' ? '.epub-container' : '.reader-body';
  const body = `document.querySelector('${viewport}')`;
  const top = () => ev(body + '.scrollTop');
  const press = async x => {
    const point = { x, y: 210 };
    await mouse('mousePressed', point);
    await mouse('mouseReleased', point);
  };
  const origin = await top();
  await move(380, 180);
  await until(hidden, format + ' 默认隐藏且不拦截正文');
  await move(757, 195);
  await until(corner + ".opacity === '1'", format + ' 右边缘唤出');
  assert.equal(await ev(shown), 'false');
  const positions = await ev("[...document.querySelectorAll('.immersive-corner button')].map(b => b.getBoundingClientRect().left + b.offsetWidth / 2)");
  await move(positions[1], 22);
  await move(positions[0], 22);
  assert.ok(await ev("document.elementFromPoint(" + positions[0] + ",22)?.closest('.immersive-tools') != null"), '从退出移向工具时按钮不移位');
  await move(380, 180);
  await until(hidden, format + ' 边缘按钮自动收起', 4500);
  await press(380);
  await until(shown + " === 'true' && " + corner + ".opacity === '1'", '点击中间同时显示工具和退出');
  if (format === 'txt') {
    await wait(1900);
    await move(400, 220);
    await wait(1500);
    assert.equal(await ev(shown), 'true', '移动鼠标延后收起');
  }
  await until(shown + " === 'false' && " + hidden, format + ' 工具栏自动收起', 4800);
  assert.equal(await top(), origin);
  for (const state of ['true', 'false']) {
    await press(380);
    await until(`${shown} === '${state}'`, format + ' 中间开关工具', 3000);
    assert.equal(await top(), origin);
  }
  // EPUB 的封面、短节不够一屏，先进入长节。
  if (format === 'epub') {
    for (let i = 0; i < 2 && await ev(body + '.scrollHeight < 1500'); i++) {
      await press(635);
      await wait(950);
    }
  }
  await ev(body + '.scrollTop = 0');
  await wait(500);
  await press(635);
  await until(body + '.scrollTop > 100', format + ' 右侧下一屏', 3000);
  await wait(550);
  assert.ok(await top() <= await ev(body + '.clientHeight'), '没有跳过一屏');
  const geometry = () => ev('[' + body + '.scrollTop,' + body + '.clientHeight,' + body + '.scrollHeight]');
  const before = await geometry();
  await cornerClick('.immersive-tools');
  for (const label of ['隐藏进度', '显示进度']) {
    await click('.immersive-status button', label);
    await wait(450);
    assert.deepEqual(await geometry(), before, format + ' 进度显隐保持章中位置');
    assert.equal(await ev("!!document.querySelector('.immersive-status time')"), label === '显示进度');
  }
  await cornerClick('.immersive-tools');
  await press(125);
  await until(body + '.scrollTop <= 1', format + ' 左侧上一屏', 3000);
  if (format !== 'txt') return;
  const paragraph = '.reader-text p[data-offset]';
  const point = await ev(`(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('${paragraph}'));
    const r = range.getClientRects()[0];
    return {x: Math.round(r.left + 12), y: Math.round(r.top + r.height / 2)};
  })()`);
  await pressDouble(point);
  await wait(450);
  assert.ok(await ev("!!getSelection().toString() && !!document.querySelector('.note-pick')"), '双击选词');
  assert.equal(await ev(shown), 'false');
  assert.equal(await top(), 0);
  await click('.note-pick button', '取消');
  assert.ok(await 拖选(paragraph), '拖选正文');
  assert.ok(await ev("!!document.querySelector('.note-pick')"), '松手后保留划线操作');
  assert.equal(await ev(shown), 'false');
  assert.equal(await top(), 0);
  await click('.note-pick button', '取消');
}

async function pressDouble(point) {
  for (const clickCount of [1, 2]) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, ...point, clickCount, button: 'left', buttons: type === 'mousePressed' ? 1 : 0 });
    }
  }
}

const preset = '.reader-panel .layout-preset';
async function tryLayout() {
  const read = () => ev("JSON.parse(localStorage.getItem('novel.read-settings'))");
  const before = await read();
  await ev(`document.querySelector('${preset}').scrollIntoView({block:'center', behavior:'instant'})`);
  await click(preset, '长文排版');
  await until(`document.querySelector('${preset}')?.textContent === '恢复原排版'`, '应用长文排版');
  assert.deepEqual(await read(), { ...before, ...LONG_READ });
  await click(preset, '恢复原排版');
  await until(`document.querySelector('${preset}')?.textContent === '长文排版'`, '恢复原排版');
  assert.deepEqual(await read(), before);
}

async function previewChapter(book) {
  const chapters = (await rpc('book.chapters', { bookId: book.id })).r;
  const before = await ev("Number(document.querySelector('.reader-text').dataset.chapter)");
  const point = await ev(`(() => {
    const r = document.querySelector('.foot-range').getBoundingClientRect();
    return { x: r.left + r.width * ${before > chapters.length / 2 ? 0.25 : 0.75}, y: r.top + r.height / 2 };
  })()`);
  await mouse('mousePressed', point);
  let target;
  try {
    await until("!!document.querySelector('.foot-preview')", '拖动显示目标章名', 3000);
    target = await ev("Number(document.querySelector('.foot-range').value)");
    assert.notEqual(target, before);
    assert.equal(await ev("document.querySelector('.foot-preview').textContent"), chapters[target].title);
    assert.equal(await ev("Number(document.querySelector('.reader-text').dataset.chapter)"), before);
  } finally {
    await mouse('mouseReleased', point);
  }
  await until(`!!document.querySelector('.reader-text[data-chapter="${target}"]')`, '松手跳章');
  assert.equal(await ev("document.querySelector('.foot-preview') === null"), true);
  assert.equal(await ev("Number(document.querySelector('.foot-range').value)"), target);
}

async function checkSeek(format) {
  const box = format === 'epub' ? "document.querySelector('.epub-container')" : "document.querySelector('.reader-body')";
  const range = "document.querySelector('.foot-range')";
  await until(`${range} && !${range}.disabled && !!${box}`, format + ' 进度条');
  await wait(500);
  await ev(`${box}.scrollTop = 187`);
  await wait(350);
  const top = await ev(box + '.scrollTop');
  const current = await ev(range + '.value');
  const label = await ev("document.querySelector('.foot-title').textContent");
  const point = await ev(`(() => {
    const el = ${range}, r = el.getBoundingClientRect();
    return { x: el.value === el.max ? r.left + 6 : r.right - 6, y: r.top + r.height / 2 };
  })()`);
  await mouse('mousePressed', point);
  try {
    await until("!!document.querySelector('.foot-preview')", format + ' 进入预览');
    await key('Escape', 'Escape', 27);
  } finally {
    await mouse('mouseReleased', point);
  }
  await until(`${range}?.value === '${current}' && !document.querySelector('.foot-preview')`, format + ' 取消预览');
  await mouse('mousePressed', point);
  let target;
  try {
    await until("!!document.querySelector('.foot-preview')", format + ' 预览');
    target = await ev(range + '.value');
    assert.notEqual(target, current);
    await wait(300);
    assert.equal(await ev(box + '.scrollTop'), top);
    assert.ok(await ev(`${box}.getBoundingClientRect().bottom <= document.querySelector('.reader-foot').getBoundingClientRect().top + 1`));
  } finally {
    await mouse('mouseReleased', point);
  }
  await until(`!!document.querySelector('.foot-return') && !!document.querySelector('.foot-title') && ${range}.value === '${target}'`, format + ' 提交跳转');
  await wait(450);
  await click('.foot-return');
  await until(`${range}.value === '${current}' && Math.abs(${box}.scrollTop - ${top}) <= 1`, format + ' 回到原处');
  assert.equal(await ev("document.querySelector('.foot-title').textContent"), label);
  await click('.foot-chapter');
  await until("!!document.querySelector('.toc')", format + ' 点章名开目录');
  await key('Escape', 'Escape', 27);
  await until("!document.querySelector('.toc')", format + ' 关闭目录');
}

async function checkToc(format) {
  const search = "document.querySelector('.toc-head input')";
  const current = `(() => {
    const rows = document.querySelectorAll('.toc-item[aria-current="true"]');
    if (rows.length !== 1) return false;
    const r = rows[0].getBoundingClientRect(), list = document.querySelector('.toc-list').getBoundingClientRect();
    return r.top >= list.top && r.bottom <= list.bottom;
  })()`;
  const open = async () => {
    await click('.reader-rail button', '目录');
    await until(current, format + ' 当前目录项可见', 5000);
    assert.ok(await ev(`document.activeElement === ${search}`));
  };
  // 两本合成 EPUB 的封面在 spine 中但不在目录里；不伪造当前目录项。
  if (format === 'epub' && await ev("Number(document.querySelector('.foot-range').value) === 0")) {
    await click('.reader-rail button', '目录');
    await until("!!document.querySelector('.toc-item')", 'EPUB 封面的真实目录');
    assert.equal(await ev("document.querySelectorAll('.toc-item[aria-current=\"true\"]').length"), 0);
    await click('.toc-item');
    await until("Number(document.querySelector('.foot-range').value) > 0 && !document.querySelector('.toc')", '从封面进入目录第一章');
  }
  await open();
  await ev(setInput(search, '不存在的目录项'));
  await until("!document.querySelector('.toc-item')", '筛空目录');
  await key('Escape', 'Escape', 27);
  await until("!document.querySelector('.toc')", '关闭目录');
  await open();
  await click('.toc-resume');
  await until(`${search}.value === '不存在的目录项'`, '恢复上次搜索');
  await click('.toc-status button');
  await until(current, '重新定位当前章节');
  if (format === 'pdf') {
    const target = await ev("document.querySelector('.reader-foot').innerText.includes('2 / ') ? 1 : 2");
    await ev(setInput(search, String(target)));
    await until("!!document.querySelector('.toc-jump')", '按页码跳转');
    await click('.toc-jump');
    await until(`document.querySelector('.reader-foot').innerText.includes('${target} / ')`, '核对 PDF 页码');
    await open();
  }
  if (format === 'txt') {
    const target = await ev("document.querySelector('.reader-text').dataset.chapter === '3' ? 5 : 4");
    await ev(setInput(search, String(target)));
    await until("!!document.querySelector('.toc-jump')", '按序号跳转');
    await key('Enter', 'Enter', 13);
    await until(`document.querySelector('.reader-text')?.dataset.chapter === '${target - 1}'`, '核对跳转位置');
    await open();
    assert.equal(await ev("!!document.querySelector('.toc-resume')"), false);
    await ev(setInput(search, '章'));
    await until("document.querySelectorAll('.toc-item').length > 1", '按章名筛选');
    await key('ArrowDown', 'ArrowDown', 40);
    await key('ArrowDown', 'ArrowDown', 40);
    assert.ok(await ev("document.activeElement === document.querySelectorAll('.toc-item')[1]"));
    const title = await ev("document.activeElement.querySelector('.toc-t').textContent");
    await key('Enter', 'Enter', 13);
    await until(`!document.querySelector('.toc') && document.querySelector('.reader-text h2')?.textContent.includes(${JSON.stringify(title)})`, '打开键盘选中的章节');
    await open();
  }
  await click('.toc-title button');
  await until("!document.querySelector('.toc')", '收起目录');
}

try {
  const books = (await rpc('book.list', { filter: { excludeReadingStatus: ['dropped'] }, limit: 60 })).r;
  await send('Emulation.setDeviceMetricsOverride', { width: 760, height: 520, deviceScaleFactor: 1, mobile: false });
  await ev("localStorage.removeItem('novel.immersive-status');localStorage.removeItem('novel.immersive')");
  const saved = { v: 2, mode: 'scroll', appearance: 'light', theme: 'shuzhai-night',
    size: 19, line: 1.7, indent: 1.5, para: 0.3, width: 51, font: '', pad: 1.5 };
  await ev(`localStorage.setItem('novel.read-settings', JSON.stringify(${JSON.stringify(saved)}))`);
  for (const [format, ready] of [['txt', '.reader-text'], ['pdf', '.viewer-body canvas'], ['epub', '.viewer-body iframe']]) {
    const book = books.find(b => b.path?.toLowerCase().endsWith('.' + format) && (format !== 'txt' || b.chapter_count > 5));
    assert.ok(book, `缺少 ${format} 测试书`);
    await reload();
    const cover = `.book[data-book-id="${book.id}"] .book-art`;
    await until(`!!document.querySelector('${cover}')`, '书架封面');
    await ev(`document.querySelector('${cover}').click()`);
    await until(`!!document.querySelector('${ready}')`, format);
    const rows = await ev(`[...document.querySelectorAll('${controls}')].map(b => {
      const r = b.getBoundingClientRect();
      return b.contains(document.elementFromPoint(r.left+r.width/2, r.top+r.height/2)) && Math.round(r.top+r.height/2);
    })`);
    assert.ok(Array.isArray(rows) && rows.length && rows.every(y => y && Math.abs(y - rows[0]) <= 1), `${format} 工具未排成可点击的一行 ${rows}`);
    await checkSeek(format);
    await checkToc(format);
    await click('.reader-rail button', '设置');
    await until("!!document.querySelector('.reader-panel')", '阅读设置');
    const colors = await ev(`(async () => {
      const button = document.querySelector('.reader-rail button[aria-current="true"]');
      await Promise.all(button.getAnimations().map(a => a.finished));
      const style = getComputedStyle(button);
      return [style.color, style.backgroundColor];
    })()`);
    assert.ok(Array.isArray(colors) && contrast(...colors.map(parseColor)) >= 4.5,
      `${format} 亮色应用搭配夜间纸色时，设置按钮对比度不足 ${colors}`);
    const labels = await ev(`[...document.querySelectorAll('.read-adjustments input')].map(el => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el && el.getAttribute('aria-label');
    })`);
    assert.deepEqual(labels, format === 'pdf' ? ['页宽', '顶部留白'] : ['字号', '行距', '段距', '正文宽度']);
    await click('.dock-toggle', '移到顶部');
    assert.ok(await ev("document.querySelector('.read-options').getBoundingClientRect().top < 30"));
    await click('.dock-toggle', '移到底部');
    if (format === 'pdf') {
      assert.equal(await ev(`!!document.querySelector('${preset}')`), false);
    } else {
      const { v, ...expected } = saved;
      const current = await ev("JSON.parse(localStorage.getItem('novel.read-settings'))");
      assert.deepEqual(current, { ...current, ...expected });
      await tryLayout();
      for (const label of labels) {
        await click(`button[aria-label="${label}增大"]`);
        const input = `document.querySelector('input[aria-label="${label}"]')`;
        await ev(`${input}.focus()`);
        await key('ArrowLeft', 'ArrowLeft', 37);
      }
      assert.deepEqual(await ev("JSON.parse(localStorage.getItem('novel.read-settings'))"), current);
      await click('.read-sections button', '字体与留白');
      await until("!!document.querySelector('.font-row')", '正文字体');
    }
    await click('.read-sections button', '纸色');
    await until("!!document.querySelector('.paper-dot')", '纸色');
    await key('Escape', 'Escape', 27);
    await until("!document.querySelector('.reader-panel')", '收起阅读设置');
    if (format === 'txt') {
      await previewChapter(book);
      await click('.reader-rail button', '设置');
      await until("!!document.querySelector('.read-sections')", '阅读设置');
      await click('.read-sections button', '阅读');
      await click('.reader-panel .tabs button', '左右翻');
      await key('Escape', 'Escape', 27);
      await until("!!document.querySelector('.page-mode .reader-text')", '左右翻');
      await click('.reader-foot button', '下一页');
      const transform = "document.querySelector('.reader-text').style.transform";
      await until(`${transform}.startsWith('translateX(-')`, '进入章内第二页');
      const original = await ev(transform);
      for (const width of [815, 760]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 520, deviceScaleFactor: 1, mobile: false });
        await wait(400);
        assert.ok(await ev(`(() => {
          const article = document.querySelector('.reader-text');
          const stride = article.offsetWidth + parseFloat(getComputedStyle(article).columnGap);
          const page = parseInt(document.querySelector('.pager-n').textContent);
          return (width !== 760 || page > 1) && new DOMMatrix(getComputedStyle(article).transform).m41 === -(page - 1) * stride;
        })()`), '调整窗口后页码和正文列一致');
      }
      await click('.reader-rail button', '纯净');
      await until("!!document.querySelector('.immersive-status time')", '分页纯净进度');
      await cornerClick('.immersive-exit');
      await until("!document.querySelector('.immersive-status')", '恢复普通底栏');
      assert.equal(await ev(transform), original);

      const height = "document.querySelector('.reader-text').clientHeight";
      const before = await ev(height);
      await click('.reader-rail button', '设置');
      await until(`!!document.querySelector('${preset}')`, '翻页排版');
      assert.equal(await ev(height), before, '打开设置不应改变分页高度');
      await tryLayout();
      assert.equal(await ev(transform), original, '恢复原来的正文列');
      await click('.read-sections button', '阅读');
      await click('.reader-panel .tabs button', '按章');
      await key('Escape', 'Escape', 27);
    }
    await click('.reader-more');
    await until("!!document.querySelector('.reader-more-panel')", '更多阅读操作');
    const items = await ev("[...document.querySelectorAll('.reader-more-panel button')].map(b => b.textContent)");
    assert.deepEqual(items, format === 'txt' ? ['评价', '编辑', '顶部', '底部', '刷新'] : ['评价', '编辑']);
    await click('.reader-more-panel button', '评价');
    await until("!!document.querySelector('.reader-main .card textarea') && !document.querySelector('.reader-more-panel')", '更多切换到评价');
    await key('Escape', 'Escape', 27);
    await until("!document.querySelector('.reader-main .card textarea')", '收起评价');
    for (const exit of ['Esc', '退出按钮']) {
      await click('.reader-rail button', '纯净');
      await until("!!document.querySelector('.immersive-exit')", '进入纯净阅读');
      assert.equal(await ev(`[...document.querySelectorAll('${controls}, .reader-foot')].some(el => el.getClientRects().length)`), false);
      await wait(400);
      if (exit === 'Esc') {
        await until("!!document.querySelector('.immersive-status time')", '显示纯净进度');
        assert.ok(await ev(`(() => {
          const bar = document.querySelector('.immersive-status');
          return bar.querySelector('.status-chapter').textContent === document.querySelector('.foot-title').textContent
            && bar.querySelector('.status-percent').textContent === document.querySelector('.foot-pct').textContent
            && bar.querySelector('time').textContent === new Date().toTimeString().slice(0, 5)
            && bar.getBoundingClientRect().top >= document.querySelector('.reader-body').getBoundingClientRect().bottom - 1
            && bar.offsetHeight <= 26 && bar.scrollWidth <= bar.clientWidth;
        })()`), format + ' 章节、进度与本地时间');
        await checkImmersiveTaps(format);
      } else assert.equal(await ev("!!document.querySelector('.immersive-status time')"), false);
      const body = "document.querySelector('.reader-body')";
      const before = await ev(`[${body}.clientHeight, ${body}.scrollTop]`);
      await cornerClick('.immersive-tools');
      await until("document.querySelector('.reader-more')?.offsetHeight > 0", '临时工具栏');
      assert.deepEqual(await ev(`[${body}.clientHeight, ${body}.scrollTop]`), before);
      const wheelTarget = format === 'epub' ? "document.querySelector('iframe').contentDocument.body" : body;
      await ev(`${wheelTarget}.dispatchEvent(new WheelEvent('wheel', {bubbles:true, deltaY:64}))`);
      await until("!document.querySelector('.reader-more')?.offsetHeight", '滚动时收起临时工具');
      await cornerClick('.immersive-tools');
      await click('.immersive-status button', exit === 'Esc' ? '隐藏进度' : '显示进度');
      await click('.reader-more');
      await until("!!document.querySelector('.reader-more-panel')", '纯净模式更多');
      await key('Escape', 'Escape', 27);
      await until("!!document.querySelector('.immersive-tools') && !document.querySelector('.reader-more')?.offsetHeight", '收起后保持纯净');
      await cornerClick('.immersive-tools');
      await click('.reader-rail button', '设置');
      await until("!!document.querySelector('.read-options')", '纯净模式设置');
      if (exit === 'Esc') {
        await checkPreferences(format, cover, ready);
        continue;
      }
      if (format === 'txt') {
        await move(2, 170);
        await wait(3200);
        assert.ok(await ev("!!document.querySelector('.read-options') && " + hidden), '设置不受边缘和超时影响');
      }
      await key('Escape', 'Escape', 27);
      await until("!!document.querySelector('.immersive-tools') && !document.querySelector('.read-options')", '关闭设置后保持纯净');
      await cornerClick('.immersive-exit');
      await until("document.querySelector('.reader-foot')?.offsetHeight > 0", '恢复阅读工具');
    }
    await click('.reader-rail button', '书架');
    await until("!document.querySelector('.reader')", '回书架');
    console.log('✔', format, '工具栏、纯净阅读和返回书架');
  }
} finally {
  await ev(immersivePreference == null ? "localStorage.removeItem('novel.immersive')" : "localStorage.setItem('novel.immersive'," + JSON.stringify(immersivePreference) + ")");
  await ev(statusPreference == null ? "localStorage.removeItem('novel.immersive-status')" : "localStorage.setItem('novel.immersive-status'," + JSON.stringify(statusPreference) + ")");
  await ev(settings == null ? "localStorage.removeItem('novel.read-settings')" : `localStorage.setItem('novel.read-settings', ${JSON.stringify(settings)})`);
  await send('Emulation.clearDeviceMetricsOverride');
  close();
}
