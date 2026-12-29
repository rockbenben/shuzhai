// 使用 make-testlib.mjs 的长章夹具，从阅读器的编辑入口换规则，再按 Esc 回到正文。
import assert from 'node:assert/strict';
import { connect, guardTestLibrary, make等待, rpc, setInput } from './cdp.mjs';

await guardTestLibrary();
const title = '长章连续阅读夹具';
const list = await rpc('book.list', { filter: { keyword: title } });
const book = list.r?.find((b) => b.title === title && b.chapter_count === 2);
assert.ok(book, '需要已扫描的两章测试夹具');
const params = { bookId: book.id };
assert.deepEqual((await rpc('chapter.rule', params)).r, null, '夹具已有自定义规则');
const pattern = '^续读定位标记';

const { ev, wait, key, reload, close } = await connect();
const until = make等待(ev, wait);
const button = (label) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
async function click(label) {
  const el = button(label);
  await until(`!!(${el}) && !(${el}).disabled`, label);
  await ev(`(${el}).click()`);
}

try {
  await reload();
  const card = `document.querySelector('.book[data-book-id="${book.id}"] .book-art')`;
  // 评价走查会把这本书标为弃坑，默认书架隐藏了弃坑书。
  if (book.reading_status === 'dropped') {
    const dropped = "[...document.querySelectorAll('.nav-item')].find(b => b.textContent.includes('弃坑'))";
    await until('!!' + dropped, '弃坑书架');
    await ev(dropped + '.click()');
  }
  await until(`!!${card}`, '夹具封面');
  await ev(`${card}.click()`);
  await until("!!document.querySelector('.reader-text h2')", '阅读器正文');
  await click('更多');
  await click('编辑');
  await click('章节怎么切…');

  const input = "document.querySelector('.modal details input')";
  await until(`!!${input} && !${input}.disabled && !!document.querySelector('.modal ol li')`, '已保存规则的预览');
  await ev(setInput(input, '('));
  await until("document.querySelector('.modal .danger')?.textContent.includes('正则无效')", '无效正则提示');
  assert.equal(await ev(`(${button('应用这条规则')}).disabled`), true);

  await ev(setInput(input, pattern));
  await until("document.querySelector('.modal ol')?.textContent.includes('续读定位标记2')", '修正后的预览');
  await click('应用这条规则');
  await until(`!!(${button('已应用')})`, '保存成功');
  const titles = await ev("Array.from(document.querySelectorAll('.modal ol li'), li => li.textContent)");
  await key('Escape', 'Escape', 27);
  await until(`!document.querySelector('.modal') && ${JSON.stringify(titles)}.includes(document.querySelector('.reader-text h2')?.textContent)`, '回到新目录中的章节');
  await click('目录');
  await until("[...document.querySelectorAll('.toc-item')].some(b => b.textContent.includes('续读定位标记2'))", '阅读器已载入新目录', 6000);
  console.log('✔ 无效规则可修正，保存后按 Esc 回到阅读器，新目录已生效');
} finally {
  try {
    await reload();
    if ((await rpc('chapter.rule', params)).r === pattern) {
      const cleared = await rpc('chapter.clearRule', params);
      assert.equal(cleared.r?.count, 2, cleared.err ?? '夹具应恢复两章');
    }
  } finally {
    close();
  }
}
