// 使用 make-testlib 的 TXT 书，分别验证范围缓存、查阅返回和清空。
import assert from 'node:assert/strict';
import { connect, guardTestLibrary, make等待, rpc, setInput, 开工具 } from './cdp.mjs';

await guardTestLibrary();
const { ev, reload, wait, close } = await connect();
const until = make等待(ev, wait);
const input = "document.querySelector('.library-search .search-box')";
const body = "document.querySelector('.library-search-body')";
const rows = "document.querySelectorAll('.library-result')";
const original = await ev("localStorage.getItem('novel.read-settings')");
let added;
try {
  const book = (await rpc('search.meta', { query: '示例书甲乙' })).r.find(b => b.chapters > 10);
  assert.ok(book, '需要 make-testlib 走查库');
  if (!(await rpc('search.indexedBooks')).r.some(b => b.bookId === book.bookId)) {
    added = book.bookId;
    await rpc('search.buildIndex', { bookIds: [added] });
  }
  await ev("localStorage.setItem('novel.read-settings', JSON.stringify({mode:'scroll'}))");
  await reload();
  await until("!!document.querySelector('.nav-tool')", '书架');
  await 开工具(ev, until)('全库搜索');
  const change = text => ev(setInput(input, text));
  const scope = n => ev(`document.querySelectorAll('.search-scopes button')[${n}].click()`);
  await change('的');
  await until("!!document.querySelector('.library-result-heading mark')", '资料高亮');
  await scope(1);
  await until("document.querySelectorAll('.library-result-snippet mark').length > 10", '正文摘录');
  const before = await ev(`${body}.scrollTop = 460; ${body}.scrollTop`);
  assert.ok(before > 0);
  await scope(0);
  await until("!!document.querySelector('.library-result-heading mark')", '切回资料');
  await scope(1);
  await until(`${body}.scrollTop === ${before}`, '恢复正文列表滚动位置');
  const target = await ev(`(() => {
    const row = [...${rows}].find(b => b.getBoundingClientRect().top >= ${body}.getBoundingClientRect().top);
    row.click();
    return row.querySelector('.library-result-meta').textContent;
  })()`);
  await until(`document.querySelector('.foot-title')?.textContent === ${JSON.stringify(target)}`, '打开命中章');
  await ev("document.querySelector('.reader-rail button[title^=返回搜索]').click()");
  await until("!!document.querySelector('.library-result[aria-current]')", '标明刚打开的结果');
  assert.equal(await ev(input + '.value'), '的');
  assert.equal(await ev(body + '.scrollTop'), before);
  assert.equal(await ev("document.querySelector('.library-result[aria-current] .library-result-meta').textContent"), target);
  await change('一个没有结果的检索词');
  await until(`${body}.innerText.includes('没有匹配')`, '无结果');
  await change('的');
  await scope(0);
  await change('');
  await wait(500);
  assert.equal(await ev(rows + '.length'), 0);
  assert.equal(await ev(input + '.value'), '');
  assert.equal(await ev("!!document.querySelector('.recent-reads, .library-search-empty .tool-empty')"), true);
  console.log('✔ 全库搜索切换、高亮、跳章、返回位置和清空');
} finally {
  if (added) await rpc('search.dropIndex', { bookIds: [added] });
  await ev(original === null ? "localStorage.removeItem('novel.read-settings')"
    : `localStorage.setItem('novel.read-settings', ${JSON.stringify(original)})`);
  await reload();
  close();
}
