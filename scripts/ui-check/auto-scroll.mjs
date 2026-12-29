import assert from 'node:assert/strict';
import { connect, guardTestLibrary, rpc, setInput } from './cdp.mjs';

await guardTestLibrary();
const { ev, reload, wait, close } = await connect();
const previous = await ev("localStorage.getItem('novel.read-settings')");
const until = async (test, label) => {
  for (let i = 0; i < 80; i++) {
    if (await ev(test)) return;
    await wait(100);
  }
  throw Error(label);
};
const press = async label => {
  const button = `[...document.querySelectorAll('.scroll-dock button,.reader-tools button')].find(b => !b.disabled &&
    (b.textContent.trim() === '${label}' || b.getAttribute('aria-label') === '${label}'))`;
  await until('!!' + button, label);
  await ev(button + '.click()');
  await wait(80);
};
try {
  const list = (await rpc('book.list', { filter: { excludeReadingStatus: ['dropped'] }, limit: 60 })).r;
  const book = (list.rows ?? list).find(b => b.chapter_count >= 6);
  assert.ok(book);
  await ev("localStorage.setItem('novel.read-settings', JSON.stringify({mode:'scroll',autoScroll:10}))");
  await reload();
  const cover = `document.querySelector('.book[data-book-id="${book.id}"] .book-art')`;
  await until('!!' + cover, '书架');
  await ev(cover + '.click()');
  await until("!!document.querySelector('.reader-text p')", '阅读器');
  await ev(`(() => {
    const original = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => original(fn, ms > 59000 && ms <= 60000 ? 1200 : ms, ...args);
  })()`);
  const box = "document.querySelector('.reader-body')";
  const chapter = "Number(document.querySelector('.reader-text')?.dataset.chapter)";
  const top = () => ev(box + '.scrollTop');
  await wait(700);
  if (await ev(chapter) >= book.chapter_count - 1) {
    await ev("document.querySelector('.reader-foot button').click()");
    await until(chapter + ' < ' + (book.chapter_count - 1), '回到前章');
  }
  await ev(box + '.scrollTop = 0');
  await press('自动滚');
  assert.ok(await ev(box + ".getBoundingClientRect().bottom <= document.querySelector('.scroll-dock').getBoundingClientRect().top + 1"));
  await wait(900);
  const slow = await top();
  assert.ok(slow >= 4 && slow < 20, '低速位移 ' + slow);
  await press('暂停');
  const paused = await top();
  await wait(350);
  assert.equal(await top(), paused);
  await press('开始');
  await ev(setInput("document.querySelector('.scroll-dock input[type=range]')", '150'));
  await wait(700);
  assert.ok(await top() - paused > 40, '即时调速');
  const before = await ev(chapter);
  await ev(box + '.scrollTop = 999999');
  await until(chapter + ' === ' + (before + 1), '自动换章');
  await until(box + '.scrollTop > 10 && ' + box + '.scrollTop < 300', '新章接续');
  await press('定时');
  await press('15 分');
  await press('15 分后停');
  await press('取消定时');
  await press('定时');
  await ev(setInput("document.querySelector('.scroll-timer input')", '1'));
  await press('开始计时');
  await press('收起');
  const rail = "[...document.querySelectorAll('.reader-tools button')].find(b => b.textContent.trim() === '自动滚')";
  assert.equal(await ev(rail + ".getAttribute('aria-current')"), 'true');
  await until(rail + ".getAttribute('aria-current') === 'false'", '收起后定时暂停');
  const stopped = await top();
  await wait(350);
  assert.equal(await top(), stopped);
  console.log('✔ 低速滚动、暂停、调速、跨章、取消定时、收起后按时停止');

  for (const ext of ['pdf', 'epub']) {
    const file = (list.rows ?? list).find(b => b.path?.toLowerCase().endsWith('.' + ext) && !b.chapter_count);
    assert.ok(file, '缺少测试书 ' + ext);
    await reload();
    const card = `document.querySelector('.book[data-book-id="${file.id}"] .book-art')`;
    await until('!!' + card, '书架');
    await ev(card + '.click()');
    const target = ext === 'pdf' ? box : "document.querySelector('.epub-container')";
    await until(ext === 'pdf' ? "!!document.querySelector('.viewer-body canvas')"
      : "!!document.querySelector('iframe')?.contentDocument?.body?.textContent", ext);
    if (ext === 'epub') {
      // 测试书只有第二章足够长。
      for (let i = 0; i < 2 && await ev(target + '.scrollHeight < 2000'); i++) {
        await ev("document.querySelector('.reader-foot button:last-child').click()");
        await wait(700);
      }
    }
    await until(target + '.scrollHeight > ' + target + '.clientHeight + 500', ext + ' 正文');
    await ev(target + '.scrollTop = 0');
    await press('自动滚');
    await until(target + '.scrollTop > 20', ext + ' 滚动');
    await press('暂停');
    await ev(target + '.scrollTop = 432');
    const position = await ev(target + '.scrollTop');
    for (const label of ['定时', '30 分', '收起']) {
      await press(label);
      await wait(500);
      assert.equal(await ev(target + '.scrollTop'), position, ext + ' ' + label + ' 保留位置');
    }
    console.log('✔ ' + ext + ' 滚动和定时面板的位置保持');
  }
} finally {
  await ev(previous === null ? "localStorage.removeItem('novel.read-settings')"
    : `localStorage.setItem('novel.read-settings', ${JSON.stringify(previous)})`);
  await reload();
  close();
}
