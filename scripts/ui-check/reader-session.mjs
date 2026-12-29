import assert from 'node:assert/strict';
import { connect, guardTestLibrary, make等待, rpc, 切档 } from './cdp.mjs';

await guardTestLibrary();
async function fixture(keyword) {
  const book = (await rpc('book.list', { filter: { keyword } })).r.find(b => b.title === keyword);
  assert.ok(book, '需要 make-testlib 走查库');
  return book;
}
const long = await fixture('长章连续阅读夹具');
const short = await fixture('示例书甲乙');
const { ev, wait, send, close, reload } = await connect();
const until = make等待(ev, wait);
const original = await ev("localStorage.getItem('novel.read-settings')");
async function button(selector, label) {
  const b = `[...document.querySelectorAll('${selector}')].find(b => !b.disabled &&
    (b.textContent.trim() === '${label}' || b.getAttribute('aria-label') === '${label}'))`;
  await until('!!' + b, label, 5000);
  await ev(b + '.click()');
  await wait(70);
}
const mode = async name => {
  await button('.reader-rail button', '设置');
  await button('.read-sections button', '阅读');
  await button('.reader-panel .tabs button', name);
  await ev("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
  const cls = name === '左右翻' ? '.page-mode' : name === '无限下滑' ? '.flow-mode' : ':not(.page-mode,.flow-mode)';
  await until(`!!document.querySelector('.reader-body${cls}') && !document.querySelector('.reader-panel')`, name, 5000);
  await wait(520);
};
async function open(book) {
  await until("!!document.querySelector('.nav-item')", '书架');
  await 切档(ev, until)(book.reading_status === 'dropped' ? '弃坑' : '全部');
  const card = `document.querySelector('.book[data-book-id="${book.id}"] .book-art')`;
  await until('!!' + card, '样本书');
  await ev(card + '.click()');
  await until("!!document.querySelector('.reader-text p')", '正文');
  await wait(850);
}
async function seekChapter(to) {
  assert.ok(Number.isInteger(to) && to >= 0);
  await ev(`(() => {
    const e = document.querySelector('.foot-range');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e, '${to}');
    e.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
  await until("document.querySelector('.foot-range').dataset.preview === 'true'", '预览章节');
  await ev("document.querySelector('.foot-range').dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))");
  await until(`document.querySelector('.foot-range').value === '${to}' && !!document.querySelector('.foot-return')`, '跳转后可返回');
  await wait(950);
}
async function exit() {
  await ev("document.querySelector('.reader-rail button').click()");
  await until("!!document.querySelector('.nav-item')", '返回书架');
  await wait(200);
}
async function saved(book) {
  const b = (await rpc('book.detail', { bookId: book.id })).r;
  return [b.chapter_idx, b.char_offset];
}

export { long, short, ev, wait, send, close, reload, until, original, button, mode, open, exit, saved, seekChapter };
