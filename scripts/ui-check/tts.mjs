// 只替换系统发声出口，手动推进段尾，避免测试速度依赖本机语音包。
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
  const button = `[...document.querySelectorAll('.tts-dock button,.reader-tools button')].find(b => !b.disabled &&
    (b.textContent.trim() === '${label}' || b.getAttribute('aria-label') === '${label}'))`;
  await until('!!' + button, label);
  await ev(button + '.click()');
  await wait(80);
};
try {
  const list = (await rpc('book.list', { filter: { excludeReadingStatus: ['dropped'] }, limit: 60 })).r;
  const book = (list.rows ?? list).find(b => b.chapter_count >= 6);
  assert.ok(book);
  await ev("localStorage.setItem('novel.read-settings', JSON.stringify({mode:'page',ttsEngine:'system',ttsRate:1}))");
  await reload();
  const cover = `document.querySelector('.book[data-book-id="${book.id}"] .book-art')`;
  await until('!!' + cover, '书架');
  await ev(cover + '.click()');
  await until("!!document.querySelector('.reader-text p')", '阅读器');
  await ev(`(() => {
    speechSynthesis.speak = u => { window.utter = u; };
    speechSynthesis.cancel = () => { window.utter = null; };
    const original = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => original(fn, ms > 59000 && ms <= 60000 ? 1200 : ms, ...args);
  })()`);
  const height = await ev("document.querySelector('.reader-body').clientHeight");
  await press('朗读');
  await press('从这里开始念');
  await press('下一段');
  await until("!!document.querySelector('p.speaking')", '段落高亮');
  assert.equal(await ev("document.querySelector('.reader-body').clientHeight"), height);
  const text = await ev('window.utter.text');
  await press('暂停');
  await press('展开');
  await press('试听一句');
  assert.notEqual(await ev('window.utter.text'), text);
  await ev('window.utter.onend()');
  await press('加快语速');
  await press('继续');
  assert.equal(await ev('window.utter.text'), text);
  assert.equal(await ev('window.utter.rate.toFixed(1)'), '1.1');
  console.log('✔ 暂停、试听和调速保留正文进度');
  await press('展开');
  await ev(setInput("document.querySelector('.voice-custom input')", '1'));
  await press('开始计时');
  await press('收起');
  await until('window.utter === null', '收起面板后定时停止');
  await press('朗读');
  await press('这一章念完');
  await press('从这里开始念');
  const chapter = await ev("document.querySelector('.reader-text').dataset.chapter");
  for (let i = 0; i < 250 && await ev("!!document.querySelector('.voice-at')"); i++) {
    await ev('window.utter.onend()');
    await wait(35);
  }
  assert.equal(await ev("document.querySelector('.reader-text').dataset.chapter"), chapter);
  assert.ok(await ev("!document.querySelector('.voice-at') && !!document.querySelector('.tts-timer')"));
  console.log('✔ 按分钟和章末定时均生效');
} finally {
  await ev(previous === null ? "localStorage.removeItem('novel.read-settings')"
    : `localStorage.setItem('novel.read-settings', ${JSON.stringify(previous)})`);
  await reload();
  close();
}
