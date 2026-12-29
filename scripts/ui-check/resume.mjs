/** 侧栏续读会改写阅读进度，只在隔离测试库运行。 */
import { connect, guardTestLibrary, rpc } from './cdp.mjs';

await guardTestLibrary();
const { ev, wait, reload, send, close } = await connect();
// 同其它走查：先刷新，别接在别人留下的那一屏上跑
await reload();
await wait(1200);

const fail = [];
const step = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✗'} ${name}${detail ? '　' + detail : ''}`);
  if (!ok) fail.push(name);
};
/** 等一个条件成立。固定等待是走查里最常见的假失败来源 */
const until = async (expr, ms = 12000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await ev(expr);
    // `ev` 失败回的是 `'ERR …'` 字符串，直接当真值会变成「等到了」——同 `make等待` 那条
    if (typeof v === 'string' && v.startsWith('ERR ')) {
      throw new Error(`等「${expr}」时探针报错：${v}`);
    }
    if (v) return true;
    await wait(300);
  }
  return false;
};
async function clickResume() {
  const { x, y } = await ev(`(() => {
    const r = document.querySelector('.nav-resume').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }
}

const books = (await rpc('book.list', { filter: { excludeReadingStatus: ['dropped'] }, limit: 50 })).r ?? [];
const text = books.find((b) => b.path && /\.(txt|md)$/i.test(b.path) && (b.chapter_count ?? 0) > 3);
const viewerBook = books.find((b) => /\.(pdf|epub)$/i.test(b.path ?? ''));
step('测试库里有一本可用的 txt（>3 章）', !!text);
step('测试库里有一本 PDF / EPUB', !!viewerBook);
if (!text || !viewerBook) {
  console.log('\n✗ 测试库缺夹具：先 node scripts/ui-check/make-testlib.mjs <目录> 再跑这一条');
  close();
  process.exit(1);
}

// 走查可能接在已读完的样本上；续读只选在读书籍，不能指望保存进度改变手工状态。
if (text.reading_status !== 'reading') {
  await rpc('reading.setStatus', { bookId: text.id, status: 'reading' });
}
await rpc('reading.save', { bookId: text.id, chapterIdx: 1, charOffset: 0 });
const chapters = (await rpc('book.chapters', { bookId: text.id })).r ?? [];
await reload();
const ready = await until("!!document.querySelector('.nav .nav-resume')");
step('侧栏显示继续阅读', ready);
if (!ready) {
  close();
  process.exit(1);
}
const aria = String(await ev("document.querySelector('.nav-resume').getAttribute('aria-label') ?? ''"));
step('续读按钮的可及名称包含书名', aria.includes(text.title), aria);
const tipText = String(await ev("document.querySelector('.nav-resume').innerText"));
step('无需悬停即可看到书名、章号和上次阅读时间',
  tipText.includes(text.title) && /第\s*2\s*章/.test(tipText)
  && /(分钟|小时|天|月|年)前|此刻/.test(tipText),
  tipText);

const recent = (await rpc('reading.recent', { limit: 10 })).r ?? [];
const me = recent.find((r) => r.bookId === text.id);
const pct = me?.percent;
const dash = await ev(
  "document.querySelector('.nav-resume-ring-bar')?.getAttribute('stroke-dasharray') ?? null",
);
step('进度弧等于真实百分比',
  dash != null && typeof pct === 'number' && Math.abs(parseFloat(dash) - pct) < 0.01,
  `弧 ${dash} / 库里 ${pct}`);

await clickResume();
const 第一章选择器 = JSON.stringify('.reader-text[data-chapter="1"]');
const opened = await until(`!!document.querySelector(${第一章选择器})`, 15000);
const h2 = String(await ev(`document.querySelector(${JSON.stringify('.reader-text[data-chapter="1"] h2')})?.textContent ?? ''`));
step('点开落在保存的那一章', opened && h2 === (chapters[1]?.title ?? ''),
  `读到「${h2}」，应为「${chapters[1]?.title ?? ''}」`);
await ev("[...document.querySelectorAll('.reader-rail button')].find((b) => b.textContent.includes('书架'))?.click()");
await until("!!document.querySelector('.nav-resume')", 12000);

/*
 * ⚠️ `markOpened` 只提升 none/want/shelved 三档状态；一本已经读完/弃坑的
 * PDF 被打开后**仍是读完/弃坑**，`选续读` 不会选它。先把状态放回在读。
 */
await wait(1200);
if (viewerBook.reading_status !== 'reading') {
  await rpc('reading.setStatus', { bookId: viewerBook.id, status: 'reading' });
}
await rpc('reading.markOpened', { bookId: viewerBook.id });
await wait(1200);
await reload();
await until("!!document.querySelector('.nav-resume-meta')");
const viewerMeta = String(await ev(
  "document.querySelector('.nav-resume-meta')?.textContent ?? ''",
));
step('PDF / EPUB 不报假章号',
  /PDF|EPUB/.test(viewerMeta) && !/第\s*\d+\s*章/.test(viewerMeta), viewerMeta);
step('PDF / EPUB 不画进度弧',
  (await ev("document.querySelectorAll('.nav-resume-ring-bar').length")) === 0);

await clickResume();
const viewerOpened = await until("!!document.querySelector('.viewer-body')", 25000);
step('PDF / EPUB 点开进查看器', viewerOpened);
if (viewerOpened) {
  await ev("[...document.querySelectorAll('.reader-rail button')].find((b) => b.textContent.includes('书架'))?.click()");
}

console.log(fail.length
  ? `\n✗ ${fail.length} 条没过：\n  - ${fail.join('\n  - ')}`
  : '\n✔ 继续阅读按钮这一条线全过');
close();
process.exit(fail.length ? 1 : 0);
