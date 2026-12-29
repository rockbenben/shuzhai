import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitParagraphs, sliceByMarks, speakingParagraph, splitImages, 第n处, type Mark } from './paragraphs.ts';

const mark = (o: number, len: number, extra: Partial<Mark> = {}): Mark => ({
  id: o,
  char_offset: o,
  length: len,
  color: 'yellow',
  note: null,
  intact: true,
  ...extra,
});

test('分段时记住每段在原文里的偏移', () => {
  const body = '第一段\n\n  第二段\n第三段';
  const ps = splitParagraphs(body);

  assert.deepEqual(ps.map((p) => p.text), ['第一段', '第二段', '第三段']);
  assert.equal(body.slice(ps[0].offset, ps[0].offset + 3), '第一段');
  assert.equal(body.slice(ps[1].offset, ps[1].offset + 3), '第二段', '缩进的空白要算进偏移');
  assert.equal(body.slice(ps[2].offset, ps[2].offset + 3), '第三段');
});

test('偏移必须按原文算，不能按渲染结果算', () => {
  // 空行和缩进被扔掉了。跟着渲染结果算的话，越往后偏得越多
  const body = '一\n\n\n二\n\n\n三';
  const ps = splitParagraphs(body);
  for (const p of ps) {
    assert.equal(body[p.offset], p.text, `第 ${p.offset} 位应该是「${p.text}」`);
  }
});

test('没有划线时整段是一片', () => {
  const p = { text: '少年提剑出门', offset: 0 };
  assert.deepEqual(sliceByMarks(p, []), [{ text: '少年提剑出门' }]);
});

test('划线落在段中间，切成三片', () => {
  const p = { text: '少年提剑出门', offset: 0 };
  const pieces = sliceByMarks(p, [mark(2, 2)]);

  assert.deepEqual(pieces.map((x) => x.text), ['少年', '提剑', '出门']);
  assert.equal(pieces[1].mark?.id, 2);
  assert.equal(pieces[0].mark, undefined);
});

test('划线从段首开始', () => {
  const p = { text: '少年提剑出门', offset: 0 };
  const pieces = sliceByMarks(p, [mark(0, 2)]);
  assert.deepEqual(pieces.map((x) => x.text), ['少年', '提剑出门']);
  assert.ok(pieces[0].mark);
});

test('划线跨段时，每段只显示落在自己身上的那部分', () => {
  // 原文：「少年提剑出门」占 0–5，\n 占 6，「风雪满衣」占 7–10
  const first = { text: '少年提剑出门', offset: 0 };
  const second = { text: '风雪满衣', offset: 7 };
  const m = mark(4, 5); // 覆盖 4–8：出、门、\n、风、雪

  assert.deepEqual(sliceByMarks(first, [m]).map((x) => x.text), ['少年提剑', '出门']);
  assert.deepEqual(sliceByMarks(second, [m]).map((x) => x.text), ['风雪', '满衣']);
});

test('完全落在别段的划线不影响这一段', () => {
  const p = { text: '少年提剑出门', offset: 0 };
  assert.deepEqual(sliceByMarks(p, [mark(100, 4)]), [{ text: '少年提剑出门' }]);
});

test('漂移的划线不画出来', () => {
  const p = { text: '少年提剑出门', offset: 0 };
  const pieces = sliceByMarks(p, [mark(2, 2, { intact: false })]);
  assert.deepEqual(pieces, [{ text: '少年提剑出门' }], '位置对不上就别画，画错比不画更糟');
});

test('重叠的部分归先开始的那条，后一条没被盖住的尾巴仍然是它自己的', () => {
  const p = { text: '少年提剑出门', offset: 0 };
  // 第一条盖 0–3「少年提剑」，第二条盖 2–5「提剑出门」，重叠的是「提剑」
  const pieces = sliceByMarks(p, [mark(0, 4), mark(2, 4)]);

  // 「提剑」判给先开始的那条：真去做区间合并的话它会同时属于两条，
  // 点它该弹哪条笔记就没有答案了。而「出门」没人跟第二条抢，仍然归它
  assert.deepEqual(pieces.map((x) => x.text), ['少年提剑', '出门']);
  assert.equal(pieces[0].mark?.id, 0);
  assert.equal(pieces[1].mark?.id, 2);
});

test('相邻不重叠的两条划线各自成片', () => {
  const p = { text: '少年提剑出门', offset: 0 };
  const pieces = sliceByMarks(p, [mark(0, 2), mark(4, 2)]);
  assert.deepEqual(pieces.map((x) => x.text), ['少年', '提剑', '出门']);
  assert.equal(pieces[0].mark?.id, 0);
  assert.equal(pieces[1].mark, undefined);
  assert.equal(pieces[2].mark?.id, 4);
});

test('切出来的片段拼回去必须等于原段', () => {
  // 这条是总保险：任何切法都不能吞字或多字
  const p = { text: '少年提剑出门，风雪满衣。', offset: 10 };
  for (const marks of [
    [mark(10, 2)],
    [mark(12, 4)],
    [mark(10, 24)],
    [mark(11, 3), mark(16, 4)],
    [mark(10, 5), mark(12, 5)],
  ]) {
    const joined = sliceByMarks(p, marks).map((x) => x.text).join('');
    assert.equal(joined, p.text, `划线 ${JSON.stringify(marks.map((m) => [m.char_offset, m.length]))}`);
  }
});

test('跟读高亮：整章原文的偏移要换算回正文段落', () => {
  const title = '第13章 峰回路转';
  const body = '\n第一段的话。\n第二段的话，长一些。\n第三段。';
  const full = title + body;
  const paras = splitParagraphs(body);
  assert.deepEqual(paras.map((p) => p.offset), [1, 8, 19]);

  // 念标题的时候正文里没有对应段落，**不能乱高亮一段**
  assert.equal(speakingParagraph(paras, 0, full, title), null);
  assert.equal(speakingParagraph(paras, title.length - 1, full, title), null);

  // 正文：整章偏移 - 标题长度 = 正文偏移
  assert.equal(speakingParagraph(paras, title.length + 1, full, title), 1);
  assert.equal(speakingParagraph(paras, title.length + 5, full, title), 1, '段中间也算这一段');
  assert.equal(speakingParagraph(paras, title.length + 8, full, title), 8);
  assert.equal(speakingParagraph(paras, title.length + 25, full, title), 19);

  // **不减那一截会整体偏后一段**——而那种错很安静，看起来一直在动，只是慢一段。
  // 这一条钉的就是「别把 shift 去掉」
  assert.notEqual(speakingParagraph(paras, title.length + 1, full, title), 19);

  // 正文不以标题开头时（清洗规则可能把标题行去掉了）不减
  const noTitle = splitParagraphs(body);
  assert.equal(speakingParagraph(noTitle, 1, body, title), 1);
});

test('正文里的图：地址摘得出来，javascript: 一律当没有', () => {
  const 图 = '<img src="https://aigcc.yuewen.com/imgChapter/28846206809924501/31881956004506208/10484061/31f682a20d8bb7939f2f7707647af3fflxcNx04i3Vb993R_hd.webp">';
  const a = splitImages(图);
  assert.equal(a.images.length, 1);
  assert.ok(a.images[0].endsWith('_hd.webp'), '地址要完整——这条 URL 有 146 个字符，正是当初那个长度上限没截住的东西');
  assert.equal(a.text.trim(), '', '整段就是一张图时，不该再剩下文字');

  // 图和字混在一段里：图摘走，字留下
  const b = splitImages('他抬头看了看' + 图 + '然后走了');
  assert.equal(b.images.length, 1);
  assert.equal(b.text, '他抬头看了看然后走了');

  // **这条是安全阀，不是洁癖**：txt 是从别处拿来的，而渲染进程是 file:// 加载的
  for (const 坏 of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'vbscript:x', '']) {
    const r = splitImages(`<img src="${坏}">`);
    assert.deepEqual(r.images, [], `${坏} 不该被当成图片地址`);
    assert.equal(r.text.trim(), '', '不认的地址，那个标签也不能留在正文里');
  }

  // 单引号、没引号、大写标签名都要认
  assert.equal(splitImages("<IMG SRC='https://a/b.png' alt=x>").images[0], 'https://a/b.png');
  assert.equal(splitImages('<img src=https://a/c.jpg >').images[0], 'https://a/c.jpg');
});

test('图前粘着不可见控制字符，整段仍算图', () => {
  const 图 = '<img src="https://aigcc.yuewen.com/imgChapter/x/58450de_hd.webp">';
  // 真实书库里的样子：全角缩进被净化剥掉后，剩两个 U+0002 贴在标签前。
  // U+0002 不是空白，trim() 去不掉——原来就栽在这，整行标签被当正文印出来。
  // ⚠️ 用转义，别写真控制字符——裸 0x02 会让文件从 grep 里消失（AGENTS.md 记过）
  const r = splitImages('\u0002\u0002' + 图);
  assert.equal(r.images.length, 1);
  assert.equal(r.imageOnly, true, 'C0 控制字符不算「看得见的字」');
  assert.equal(r.text, '\u0002\u0002', '残字原样留着，不替调用方改文本');

  // 零宽、BOM 同一类
  assert.equal(splitImages('\u200c\u200d\ufeff' + 图).imageOnly, true);

  // 只要有一个真字，就是图文混排，不整段当图
  assert.equal(splitImages('\u0002字' + 图).imageOnly, false);
  // 没有可认的图片地址时也不成立
  assert.equal(splitImages('\u0002<img src="javascript:alert(1)">').imageOnly, false);
});

test('Legado 彩蛋章 <img> 带后缀 JSON 且与文字混排：摘出图片地址并对齐各文字段偏移', () => {
  const imgUrl = 'https://v.tingbook.com/d604fcc1vodtranscq1400301248/c65e092e5145403704423100365/coverBySnapshot/coverBySnapshot_10_0.jpg';
  const tag = `<img src="${imgUrl},{"click":"videoh('https://v.tingbook.com/d604fcc1vodtranscq1400301248/c65e092e5145403704423100365/v.f30.mp4?t=6999afa1&rlimit=3&us=243143849&sign=47149658c40e7f168571175c6679c880','艾薇儿·范宁','${imgUrl}','1046478126','869162141')"}">`;
  const line = `彩蛋章 艾薇儿·范宁${tag}点击图片，播放视频。`;

  const r = splitImages(line);
  assert.equal(r.imageOnly, false);
  assert.deepEqual(r.images, [imgUrl]);
  assert.equal(r.text, '彩蛋章 艾薇儿·范宁点击图片，播放视频。');
  assert.deepEqual(r.segments, [
    { kind: 'text', text: '彩蛋章 艾薇儿·范宁', offset: 0 },
    { kind: 'img', src: imgUrl },
    { kind: 'text', text: '点击图片，播放视频。', offset: '彩蛋章 艾薇儿·范宁'.length + tag.length },
  ]);

  for (const seg of r.segments) {
    if (seg.kind === 'text') {
      assert.equal(line.slice(seg.offset, seg.offset + seg.text.length), seg.text);
    }
  }

  // 后半段文字的划线偏移量与原文一致（para.offset + seg.offset）
  const tailSeg = r.segments[2];
  assert.equal(tailSeg.kind, 'text');
  const paraOffset = 100;
  const rawHighlightStart = paraOffset + line.indexOf('播放视频');
  const pieces = sliceByMarks(
    { text: tailSeg.text, offset: paraOffset + tailSeg.offset },
    [mark(rawHighlightStart, 4)],
  );
  assert.deepEqual(pieces.map((p) => ({ text: p.text, marked: !!p.mark })), [
    { text: '点击图片，', marked: false },
    { text: '播放视频', marked: true },
    { text: '。', marked: false },
  ]);
});

test('<img> 属性边界：单引号/无引号 Legado 后缀、普通逗号 URL、非法主机、data-src 前置', () => {
  assert.equal(
    splitImages(`<img src='https://a.com/x.jpg,{"headers":{"Referer":"https://a.com"}}'>`).images[0],
    'https://a.com/x.jpg',
  );
  assert.equal(
    splitImages('<img src=https://a.com/y.jpg,{"click":"x"}>').images[0],
    'https://a.com/y.jpg',
  );
  // URL 路径里的逗号（如 OSS/CDN 缩放参数）不带 { 时保留完整地址
  assert.equal(
    splitImages('<img src="https://a.com/img/w_400,h_300/x.jpg">').images[0],
    'https://a.com/img/w_400,h_300/x.jpg',
  );
  // 剥完后缀后若不再是合法 http(s) URL 则拒绝
  assert.deepEqual(splitImages('<img src="https://,{"click":"x"}">').images, []);
  // data-src 在前时不能错抓 data-src，只认 src 属性
  assert.equal(
    splitImages('<img data-src="https://a.com/lazy.jpg" src="https://a.com/real.jpg">').images[0],
    'https://a.com/real.jpg',
  );
});

/*
 * **搜索结果「跳过去」的落点**（`SearchHit.ordinal` 使的那一半）。
 *
 * 为什么是数「第几处」，而不是把命中的字符偏移搬过去：偏移要在两份文本之间
 * 对得上，而这两份——搜的时候手里那份（**文件的字节**、逐行解码）、屏幕上画出来
 * 那份（清洗后、剥掉标题的正文，段落还带缩进）——中间隔着解码、净化规则改长度、
 * 剥标题、繁简字形四道。每一道都能偏，而**偏了不报错，只是跳到别处去**
 * （`lessons.md`「偏移量是字节，不是字符」、`pdf-text.ts` 顶上那句「两把尺」）。
 *
 * 序号不需要换算：两边都在自己那一份里，按看到的顺序数同一个词。
 */
test('第n处：按屏幕上看到的顺序数，给出那一段的偏移', () => {
  const 标题 = '第二章 客栈遇故人';
  const ps = splitParagraphs('\n他在客栈里遇到了旧识。\n中间一句不相干的话。\n客栈的门开了。');

  // 标题里那一处排第 1——它确实画在屏幕上（那个 `<h2>`），搜的时候也数了它
  assert.equal(第n处(标题, ps, '客栈', 1)?.offset, 0, '落在章首');
  assert.equal(第n处(标题, ps, '客栈', 2)?.offset, ps[0].offset, '第一段的偏移');
  assert.equal(第n处(标题, ps, '客栈', 3)?.offset, ps[2].offset);
});

/**
 * ⚠️ **这一条是「宁可落章首，也别猜一个位置」的判据。**
 * 数不到第 n 处，多半是两边那份文本对不上（净化有 `whole` 规则、章节刚重切过），
 * 这时候随便落一处比落回章首难发现得多——同 `造Range` 那句「越界要回 null，
 * 不要夹」，也同 `reanchor` 那句「猜错了是把笔记贴到另一句话上」。
 */
test('第n处：数不到就回 null，不猜第一处', () => {
  const ps = splitParagraphs('只有一处。');
  assert.equal(第n处('标题', ps, '一处', 2), null, '超出实际处数');
  assert.equal(第n处('标题', ps, '没有这个词', 1), null);
  assert.equal(第n处('标题', ps, '一处', 0), null, '第几处从 1 起，0 是无效输入');
});
