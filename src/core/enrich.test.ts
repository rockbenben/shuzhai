import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.ts';
import {
  normalizeForMatch,
  isExactMatch,
  applyCandidate,
  downloadCover,
  searchSource,
  validateCoverBytes,
  mergeCandidates,
  type Candidate,
} from './enrich.ts';
import { addLink, listLinks } from './links.ts';
import { listTags, tagBooks } from './library.ts';
import { coverDataUrl } from './cover.ts';

let dir: string;
let userData: string;
let db: DatabaseSync;
let bookId: number;

test('没有 Content-Length 的超大封面在读取途中取消，保留原封面', async () => {
  let pulled=0;
  let cancelled=false;
  const stream=new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(1024*1024));
      if(pulled === 12) controller.close();
    },
    cancel() { cancelled=true; },
  });
  const original=join(userData,'old.png');
  const {writeFileSync}=await import('node:fs');
  writeFileSync(original,PNG);
  db.prepare('update book set cover_path=? where id=?').run(original,bookId);
  await assert.rejects(downloadCover(userData,bookId,'https://fixture.invalid/cover',{
    fetchImpl:async()=>new Response(stream,{headers:{'content-type':'image/png'}}),
  }),/5MB|封面.*大/);
  assert.equal(cancelled,true);
  assert.ok(pulled<12);
  assert.ok(existsSync(original));
  assert.equal((db.prepare('select cover_path from book where id=?').get(bookId) as {cover_path:string}).cover_path,original);
});

// 真 PNG 文件头 + 补齐到 2KB 以上——downloadCover 现在会校验字节大小，
// 原来那张 67 字节的 1x1 占位图过不了 validateCoverBytes 的下限
const PNG = Buffer.concat([
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
  Buffer.alloc(2048),
]);

/** 假的 fetch：只认我们给的那几个地址 */
const fakeFetch = (routes: Record<string, { type?: string; body?: Buffer | string; status?: number }>) =>
  (async (url: string | URL | Request) => {
    const r = routes[String(url)];
    if (!r) return { ok: false, status: 404, headers: new Headers(), text: async () => '' } as Response;
    const headers = new Headers({ 'content-type': r.type ?? 'image/png' });
    const buf = Buffer.isBuffer(r.body) ? r.body : Buffer.from(String(r.body ?? ''));
    return new Response(new Uint8Array(buf), { status: r.status ?? 200, headers });
  }) as typeof globalThis.fetch;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'novel-enrich-'));
  userData = join(dir, 'userData');
  mkdirSync(userData);
  db = openDb(join(dir, 'library.db'));
  bookId = Number(
    db.prepare("insert into book(title, author) values('示例书甲', '示例某人乙')").run().lastInsertRowid,
  );
  db.prepare('insert into reading_state(book_id) values(?)').run(bookId);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

// ── 匹配判据 ─────────────────────────────────────────────

test('归一化只做不改变身份的处理', () => {
  assert.equal(normalizeForMatch('《示例书甲》'), '示例书甲');
  assert.equal(normalizeForMatch(' 示例书 甲 '), '示例书甲');
  assert.equal(normalizeForMatch('ＡＢＣ'), 'abc', '全角转半角');
  assert.notEqual(normalizeForMatch('示例书甲'), normalizeForMatch('示例书甲之无上之境'));
});

test('书名和作者都一致才算匹配', () => {
  const local = { title: '示例书甲', author: '示例某人乙' };
  assert.equal(isExactMatch(local, { title: '《示例书甲》', author: '示例某人乙' }).matched, true);
  assert.equal(isExactMatch(local, { title: '示例书甲', author: '别人' }).matched, false);
  assert.equal(isExactMatch(local, { title: '示例书甲2', author: '示例某人乙' }).matched, false);
});

test('本地没有作者时不算匹配——只靠书名认太容易张冠李戴', () => {
  const r = isExactMatch({ title: '示例书甲', author: null }, { title: '示例书甲', author: '示例某人乙' });
  assert.equal(r.matched, false);
  assert.match(r.reason!, /只靠书名/);
});

test('不匹配时说清楚是哪儿对不上', () => {
  const r = isExactMatch({ title: '甲', author: '乙' }, { title: '丙', author: '乙' });
  assert.match(r.reason!, /书名不一致/);
  assert.match(r.reason!, /甲/);
  assert.match(r.reason!, /丙/);
});

// ── 应用候选 ─────────────────────────────────────────────

const good: Candidate = {
  title: '示例书甲',
  author: '示例某人乙',
  url: 'https://example.com/book/1',
  coverUrl: 'https://example.com/cover.png',
  category: '玄幻',
  tags: ['热血', '升级流'],
  intro: '这是简介',
  site: '示例站',
};

const routes = { 'https://example.com/cover.png': { type: 'image/png', body: PNG } };

test('完全匹配时把官网、封面、分类、标签都补上', async () => {
  const r = await applyCandidate(db, userData, bookId, good, { fetchImpl: fakeFetch(routes) });

  assert.ok(r.applied.includes('官网地址'));
  assert.ok(r.applied.includes('封面'));
  assert.ok(r.applied.some((x) => x.includes('玄幻')));
  assert.ok(r.applied.some((x) => x.includes('标签')));

  assert.equal(listLinks(db, bookId).length, 1);
  assert.equal(listLinks(db, bookId)[0].is_primary, 1);
  assert.deepEqual(listTags(db).map((t) => t.name).sort(), ['升级流', '热血']);
  assert.ok(await coverDataUrl(db, bookId));
  assert.equal(
    (db.prepare('select source_site from book where id = ?').get(bookId) as { source_site: string })
      .source_site,
    '示例站',
  );
});

test('已有主地址的书应用候选，不会被候选的官网悄悄顶替成主地址', async () => {
  // 用户自己填的地址（模拟手工设置）
  addLink(db, bookId, 'https://user.example/mine');
  assert.equal(listLinks(db, bookId).find((l) => l.url === 'https://user.example/mine')?.is_primary, 1);

  const r = await applyCandidate(db, userData, bookId, good, { fetchImpl: fakeFetch(routes) });
  assert.ok(r.applied.includes('官网地址'), '候选的官网地址照样要记下来');

  const links = listLinks(db, bookId);
  assert.equal(links.length, 2);
  assert.equal(
    links.find((l) => l.url === 'https://user.example/mine')?.is_primary,
    1,
    '用户自己设的主地址不该被抓来的候选覆盖',
  );
  assert.equal(links.find((l) => l.url === good.url)?.is_primary, 0);
});

test('不匹配的候选一律拒绝，一个字段都不写', async () => {
  await assert.rejects(
    () => applyCandidate(db, userData, bookId, { ...good, author: '张冠李戴' }, { fetchImpl: fakeFetch(routes) }),
    /作者不一致/,
  );
  assert.equal(listLinks(db, bookId).length, 0);
  assert.equal(listTags(db).length, 0);
  assert.equal(await coverDataUrl(db, bookId), null);
});

// ── 详情页路径（trustIdentity：身份来自用户亲手粘的链接）──────────────

test('trustIdentity：书名和本地对不上也照补，但绝不改本地书名', async () => {
  // 文件名没起准、用户贴了正确详情页：对面书名和本地不一样
  const r = await applyCandidate(
    db, userData, bookId,
    { ...good, title: '完全不同的书名', intro: '对面的简介' },
    { fetchImpl: fakeFetch(routes), trustIdentity: true },
  );
  assert.ok(r.applied.includes('简介'));
  assert.equal(
    (db.prepare('select title from book where id = ?').get(bookId) as { title: string }).title,
    '示例书甲',
    '书名以本地为准，候选书名只用于预览警告',
  );
});

test('trustIdentity：本地没作者时从对面补上；已有作者绝不覆盖', async () => {
  // 一本文件名没解析出作者的书（详情页路径最该帮上的情况）
  const noAuthor = Number(
    db.prepare("insert into book(title, author) values('某本没作者的书', null)").run().lastInsertRowid,
  );
  const r = await applyCandidate(
    db, userData, noAuthor,
    { title: '某本没作者的书', author: '补来的作者', site: '示例站' },
    { trustIdentity: true },
  );
  assert.ok(r.applied.includes('作者'));
  assert.equal(
    (db.prepare('select author from book where id = ?').get(noAuthor) as { author: string | null }).author,
    '补来的作者',
  );

  // 已有作者的书：哪怕对面作者名不一样也只跳过、不覆盖
  const r2 = await applyCandidate(
    db, userData, bookId,
    { ...good, author: '别人' },
    { fetchImpl: fakeFetch(routes), trustIdentity: true },
  );
  assert.ok(r2.skipped.some((s) => s.includes('作者')));
  assert.equal(
    (db.prepare('select author from book where id = ?').get(bookId) as { author: string }).author,
    '示例某人乙',
  );
});

test('不走 trustIdentity 时，书名不一致照旧拒绝（搜索匹配的门没有被拆）', async () => {
  await assert.rejects(
    () => applyCandidate(
      db, userData, bookId,
      { ...good, title: '完全不同的书名' },
      { fetchImpl: fakeFetch(routes) },
    ),
    /书名不一致/,
  );
});

/*
 * **联网补全：空着的属性都尽量补上，标过的一律不碰。**
 *
 * 连载状态这一项原来**候选里压根没有**——书表里有这一列、网上也明写着，
 * 可补全这条路从来不写它，于是书上的「连载状态」永远是「未知」。
 * 来源站点是反过来：原来**无条件覆盖**，用户自己填的会被抓来的顶掉，
 * 和本模块「只补空缺」那条判据不是一回事。
 */
test('连载状态：空着的补上，本地标过的不碰', async () => {
  const r = await applyCandidate(
    db, userData, bookId,
    { ...good, serialStatus: 'ongoing' },
    { fetchImpl: fakeFetch(routes) },
  );
  assert.ok(r.applied.includes('连载状态'), `这次补了什么：${r.applied.join('、')}`);
  assert.equal(
    (db.prepare('select serial_status from book where id = ?').get(bookId) as { serial_status: string }).serial_status,
    'ongoing',
  );

  // 本地标过的一律不碰（同「只补空缺」）
  db.prepare("update book set serial_status = 'finished' where id = ?").run(bookId);
  const r2 = await applyCandidate(
    db, userData, bookId,
    { ...good, serialStatus: 'ongoing' },
    { fetchImpl: fakeFetch(routes) },
  );
  assert.ok(r2.skipped.some((s) => s.includes('连载状态')));
  assert.equal(
    (db.prepare('select serial_status from book where id = ?').get(bookId) as { serial_status: string }).serial_status,
    'finished',
    '本地标过的不许被盖掉',
  );
});

test('来源站点也是「只补空缺」：本地填过的不覆盖', async () => {
  db.prepare("update book set source_site = '我自己填的' where id = ?").run(bookId);
  const r = await applyCandidate(db, userData, bookId, good, { fetchImpl: fakeFetch(routes) });
  assert.ok(r.skipped.some((s) => s.includes('来源站点')));
  assert.equal(
    (db.prepare('select source_site from book where id = ?').get(bookId) as { source_site: string }).source_site,
    '我自己填的',
  );
});

test('本地已有的简介和封面不被覆盖', async () => {
  db.prepare("update book set intro = '我自己写的简介' where id = ?").run(bookId);
  await applyCandidate(db, userData, bookId, good, { fetchImpl: fakeFetch(routes) });
  assert.equal(
    (db.prepare('select intro from book where id = ?').get(bookId) as { intro: string }).intro,
    '我自己写的简介',
  );

  // 再来一次，这次本地已经有封面了
  const before = readdirSync(join(userData, 'covers')).length;
  const r = await applyCandidate(db, userData, bookId, good, { fetchImpl: fakeFetch(routes) });
  assert.ok(r.skipped.some((s) => s.includes('封面')));
  assert.equal(readdirSync(join(userData, 'covers')).length, before, '不该又下一张');
});

test('本地已有的分类不被覆盖', async () => {
  db.prepare("insert into category(name) values('我的专属分类')").run();
  const catId = (db.prepare("select id from category where name = '我的专属分类'").get() as { id: number }).id;
  db.prepare('update book set category_id = ? where id = ?').run(catId, bookId);

  const r = await applyCandidate(db, userData, bookId, { ...good, category: '仙侠' }, { fetchImpl: fakeFetch(routes) });
  assert.ok(r.skipped.some((s) => s.includes('分类')));
  const currentCat = (db.prepare('select category_id from book where id = ?').get(bookId) as { category_id: number }).category_id;
  assert.equal(currentCat, catId, '本地分类不该被覆盖');
});


test('封面下载按 Content-Type 定扩展名，不信 URL 后缀', async () => {
  const url = 'https://example.com/img?id=123'; // 没有后缀
  const path = await downloadCover(userData, bookId, url, {
    fetchImpl: fakeFetch({ [url]: { type: 'image/jpeg', body: PNG } }),
  });
  assert.ok(path.endsWith('.jpg'), path);
  assert.ok(existsSync(path));
});

test('返回的不是图片就拒绝，别把一个 HTML 错误页当封面存下来', async () => {
  const url = 'https://example.com/notfound';
  await assert.rejects(
    () => downloadCover(userData, bookId, url, {
      fetchImpl: fakeFetch({ [url]: { type: 'text/html', body: '<html>404</html>' } }),
    }),
    /不是图片/,
  );
});

test('封面下载失败不该让整条补全失败', async () => {
  const r = await applyCandidate(
    db,
    userData,
    bookId,
    { ...good, coverUrl: 'https://example.com/broken.png' },
    { fetchImpl: fakeFetch({}) },
  );
  assert.ok(r.applied.includes('官网地址'), '别的字段照常写进去');
  assert.ok(r.skipped.some((s) => s.includes('封面')));
});

test('标签会被清洗：去空、限长、限量', async () => {
  await applyCandidate(
    db,
    userData,
    bookId,
    { ...good, tags: ['  正常  ', '', '   ', '这个标签特别特别特别特别特别特别长超过二十个字了', ...Array.from({ length: 20 }, (_, i) => `标签${i}`)] },
    { fetchImpl: fakeFetch(routes) },
  );
  const tags = listTags(db).map((t) => t.name);
  assert.ok(tags.includes('正常'), '首尾空白要去掉');
  assert.ok(!tags.some((t) => t.length > 20), '过长的不要');
  assert.ok(tags.length <= 12, `最多 12 个，实际 ${tags.length}`);
});

// ── 可插拔的抓取源 ───────────────────────────────────────

test('按配置的正则从搜索页提取候选', async () => {
  const html = `
    <li><a href="/b/1">示例书甲</a><span>示例某人乙</span></li>
    <li><a href="/b/2">示例书甲乙</a><span>示例某人甲</span></li>`;
  const url = 'https://site.test/search?q=%E7%A4%BA%E4%BE%8B%E4%B9%A6%E7%94%B2';

  const list = await searchSource(
    {
      name: '测试站',
      searchUrl: 'https://site.test/search?q={q}',
      itemPattern: '<a href="([^"]+)">([^<]+)</a><span>([^<]+)</span>',
      urlGroup: 1,
      titleGroup: 2,
      authorGroup: 3,
    },
    '示例书甲',
    { fetchImpl: fakeFetch({ [url]: { type: 'text/html', body: html } }) },
  );

  assert.equal(list.length, 2);
  assert.equal(list[0].title, '示例书甲');
  assert.equal(list[0].author, '示例某人乙');
  assert.equal(list[0].site, '测试站');
});

test('提取规则的正则坏了要说清楚', async () => {
  await assert.rejects(
    () =>
      searchSource(
        { name: 'x', searchUrl: 'https://site.test/s?q={q}', itemPattern: '(未闭合', titleGroup: 1, authorGroup: 2 },
        '书',
        { fetchImpl: fakeFetch({ 'https://site.test/s?q=%E4%B9%A6': { type: 'text/html', body: 'x' } }) },
      ),
    /正则无效/,
  );
});

// ── 封面字节校验 ──────────────────────────

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(4000).fill(0)]);

test('校验：真 JPEG 过，占位图 URL 拒', () => {
  assert.equal(validateCoverBytes(JPEG, 'https://bookcover.yuewen.com/x/150').ok, true);
  const r = validateCoverBytes(JPEG, 'https://x/images/common/default_book.png');
  assert.equal(r.ok, false, '占位图必须被拒，哪怕字节看起来像图');
});

test('校验：不是图片的字节拒（看文件头，不是看扩展名）', () => {
  const html = new TextEncoder().encode('<html>404 not found</html>'.repeat(200));
  assert.equal(validateCoverBytes(html, 'https://x/cover.jpg').ok, false);
});

test('校验：太小和太大都拒', () => {
  assert.equal(validateCoverBytes(JPEG.slice(0, 500), 'https://x/c').ok, false, '500 字节不是封面');
  const huge = new Uint8Array(6 * 1024 * 1024);
  huge.set([0xff, 0xd8, 0xff]);
  assert.equal(validateCoverBytes(huge, 'https://x/c').ok, false);
});

test('校验：PNG 和 WEBP 也认', () => {
  const png = new Uint8Array(3000); png.set([0x89, 0x50, 0x4e, 0x47]);
  assert.equal(validateCoverBytes(png, 'https://x/c').ok, true);
  const webp = new Uint8Array(3000);
  webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.equal(validateCoverBytes(webp, 'https://x/c').ok, true);
});

test('mergeCandidates：详情页字段优先，封面用搜索候选兜底', () => {
  const detail: Candidate = {
    title: '示例书甲', author: '示例某人乙', site: 'qidian',
    intro: '这里是简介', category: '玄幻', tags: ['热血', '升级'],
    url: 'https://www.qidian.com/book/123/',
  };
  const search: Candidate = {
    title: '示例书甲', author: '示例某人乙', site: 'qidian',
    coverUrl: 'https://x.com/cover.jpg',
    url: 'https://www.qidian.com/book/123/',
  };
  const m = mergeCandidates(detail, search);
  assert.equal(m.intro, '这里是简介');
  assert.equal(m.category, '玄幻');
  assert.deepEqual(m.tags, ['热血', '升级']);
  assert.equal(m.coverUrl, 'https://x.com/cover.jpg', '详情页没给图 → 用搜索结果的缩略图');
  assert.equal(m.url, 'https://www.qidian.com/book/123/');
});

test('mergeCandidates：详情页自己有封面时不用搜索的', () => {
  const m = mergeCandidates(
    { title: '甲', author: null, coverUrl: 'https://a/detail.jpg' },
    { title: '甲', author: null, coverUrl: 'https://a/thumb.jpg' },
  );
  assert.equal(m.coverUrl, 'https://a/detail.jpg');
});

test('mergeCandidates：tags 两边都有时拼接去重，保详情页顺序', () => {
  const m = mergeCandidates(
    { title: '甲', author: null, tags: ['热血', '升级'] },
    { title: '甲', author: null, tags: ['升级', '爽文'] },
  );
  assert.deepEqual(m.tags, ['热血', '升级', '爽文']);
});

test('mergeCandidates：两边都没 tags 时不产出空数组', () => {
  const m = mergeCandidates({ title: '甲', author: null }, { title: '甲', author: null });
  assert.equal(m.tags, undefined);
  assert.equal(m.intro, undefined);
});

test('mergeCandidates：详情页没给 tags 时用搜索候选的', () => {
  const m = mergeCandidates(
    { title: '甲', author: null, intro: '详情页简介' },
    { title: '甲', author: null, tags: ['热血', '爽文'] },
  );
  assert.deepEqual(m.tags, ['热血', '爽文']);
  assert.equal(m.intro, '详情页简介');
});

// ── 封面下载的身份与占位图 ────────────────────────────────

test('封面下载带 Referer 和普通 Chrome UA', async () => {
  // 豆瓣图床没有 Referer 直接回 HTTP 418，正文是 14 字节的假 JPEG；
  // 不带的旧写法把 620 本豆瓣书里的 609 本封面静默丢掉了
  const url = 'https://img3.doubanio.com/view/subject/l/public/s26355120.jpg';
  let seen: Headers | undefined;
  const capture = (async (_input: string | URL | Request, init?: RequestInit) => {
    seen = new Headers(init?.headers);
    return new Response(new Uint8Array(PNG), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    });
  }) as typeof globalThis.fetch;

  const path = await downloadCover(userData, bookId, url, {
    fetchImpl: capture,
    referer: 'https://book.douban.com/',
  });
  assert.ok(existsSync(path));
  assert.equal(seen!.get('referer'), 'https://book.douban.com/');
  assert.match(seen!.get('user-agent') ?? '', /Chrome\//);
  assert.doesNotMatch(seen!.get('user-agent') ?? '', /Electron/i);
});

test('applyCandidate 把候选那一页当封面 Referer', async () => {
  let referer = '';
  const capture = (async (_input: string | URL | Request, init?: RequestInit) => {
    referer = new Headers(init?.headers).get('referer') ?? '';
    return new Response(new Uint8Array(PNG), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  }) as typeof globalThis.fetch;

  const r = await applyCandidate(
    db,
    userData,
    bookId,
    {
      ...good,
      url: 'https://book.douban.com/subject/36440795/',
      coverUrl: 'https://img3.doubanio.com/view/subject/l/public/s34558522.jpg',
    },
    { fetchImpl: capture },
  );
  assert.ok(r.applied.includes('封面'));
  assert.equal(referer, 'https://book.douban.com/', '图床要的是来源站，不是图片地址');
});

test('豆瓣默认封面 book-default-lpic.gif 不算封面', () => {
  // 没有封面的豆瓣条目给的是这张灰底占位图，文件头/体积都过得了原来的三道校验
  const r = validateCoverBytes(
    JPEG,
    'https://asset.doubanio.com/cuphead/book-static/pics/book-default-lpic.gif',
  );
  assert.equal(r.ok, false, '占位封面存下去就是书架上多一张灰底图');
});

// ── 标签：集合字段也按「空着才补」办 ──────────────────────

test('本地已有标签时，官网标签不再追加——标签是用户可编辑的', async () => {
  tagBooks(db, [bookId], ['我自己打的标签']);
  const r = await applyCandidate(db, userData, bookId, good, { fetchImpl: fakeFetch(routes) });
  assert.ok(r.skipped.some((s) => s.includes('标签')), '这次补了什么：' + r.applied.join('、'));
  assert.deepEqual(listTags(db).map((t) => t.name), ['我自己打的标签'], '一个官网标签都不许加进来');
});

test('本地一个标签都没有时，官网标签照旧补上', async () => {
  const r = await applyCandidate(db, userData, bookId, good, { fetchImpl: fakeFetch(routes) });
  assert.ok(r.applied.some((s) => s.includes('标签')));
  assert.deepEqual(listTags(db).map((t) => t.name).sort(), ['升级流', '热血']);
});
