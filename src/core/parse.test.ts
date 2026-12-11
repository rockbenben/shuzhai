import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectEncoding, decodeText, textScore } from './encoding.ts';
import { splitLines, parseChapters, scoreRule, BUILTIN_RULES } from './chapter.ts';

/**
 * 真实 GBK 字节，用 Windows 936 代码页生成一次后固化在这里
 * （Node 只能解 GBK、编不出来，所以 fixture 不能在测试里现造）。
 * 原文：第一章 初入江湖 / 少年提剑出门，风雪满衣。/ 第二章 客栈遇故人 / 他在客栈里遇到了旧识。
 */
const GBK_SAMPLE = Buffer.from(
  'b5dad2bbd5c220b3f5c8ebbdadbafe0ac9d9c4eacce1bda3b3f6c3c5a3acb7e7d1a9c2fad2c2a1a3' +
    '0ab5dab6fed5c220bfcdd5bbd3f6b9cac8cb0acbfbd4dabfcdd5bbc0efd3f6b5bdc1cbbec9cab6a1a3',
  'hex',
);

/** 造一本 UTF-8 的书：每章带足够长的正文，越过平均章节长度下限 */
function makeBook(titles: string[], filler = '风雪夜归人，孤灯照旧影。'.repeat(47)): Buffer {
  return Buffer.from(titles.map((t) => `${t}\n${filler}\n`).join(''), 'utf8');
}

test('BOM 优先，且解码时被跳过', () => {
  const buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('第一章 开端', 'utf8')]);
  const d = detectEncoding(buf);
  assert.equal(d.encoding, 'utf-8');
  assert.equal(d.confidence, 1);
  assert.equal(decodeText(buf, 'utf-8'), '第一章 开端', 'BOM 不该出现在正文里');
});

test('GBK 中文能被认出来——即使它整段都是合法的 UTF-8 字节', () => {
  // 这条是这个模块存在的理由：单看 UTF-8 校验会误判，必须靠常用字打分翻盘
  const d = detectEncoding(GBK_SAMPLE);
  assert.equal(d.encoding, 'gb18030');
  assert.ok(decodeText(GBK_SAMPLE, 'gb18030').startsWith('第一章 初入江湖'));
});

test('用错编码解出来的文本，打分必须明显低于用对的', () => {
  const right = textScore(decodeText(GBK_SAMPLE, 'gb18030'));
  const wrong = textScore(decodeText(GBK_SAMPLE, 'big5'));
  assert.ok(right > wrong, `gb18030(${right.toFixed(3)}) 应高于 big5(${wrong.toFixed(3)})`);
});

test('纯 ASCII 不该被判成 GB18030', () => {
  assert.equal(detectEncoding(Buffer.from('Chapter 1\nHello world.\n', 'utf8')).encoding, 'utf-8');
});

test('无 BOM 的中文 UTF-16 也能认出来', () => {
  // 中文 UTF-16 里汉字两个字节都非零，「数 0x00」那类启发式在这儿一个都数不到，
  // 只能靠打分。这条测例挡的就是有人再把那种判据加回来。
  const buf = Buffer.from('第一章 开端\n少年提剑出门。\n'.repeat(33), 'utf16le');
  assert.equal(detectEncoding(buf).encoding, 'utf-16le');
});

test('splitLines 的字节偏移在 GBK 下必须精确', () => {
  // 最关键的一条：offset 是要喂给 fs.read 的字节偏移，字符数在 GBK 下对不上
  const lines = splitLines(GBK_SAMPLE, 'gb18030');
  assert.equal(lines.length, 4);
  for (const line of lines) {
    const slice = GBK_SAMPLE.subarray(line.byteOffset, line.byteOffset + Buffer.byteLength(line.text, 'utf8'));
    assert.ok(
      new TextDecoder('gb18030').decode(slice).startsWith(line.text.slice(0, 3)),
      `偏移 ${line.byteOffset} 处读到的不是这一行`,
    );
  }
  assert.equal(lines[2].text, '第二章 客栈遇故人');
});

test('按偏移量切回去，读到的就是那一章', () => {
  // 整个应用「不存正文、按偏移读」的前提就是这条不变式
  const buf = makeBook(['第一章 初入江湖', '第二章 客栈遇故人', '第三章 雪夜刀光']);
  const { chapters, recognized, ruleName } = parseChapters(buf, 'utf-8');

  assert.ok(recognized);
  assert.equal(ruleName, 'standard');
  assert.equal(chapters.length, 3);

  for (const ch of chapters) {
    const text = buf.subarray(ch.offset, ch.offset + ch.length).toString('utf8');
    assert.ok(text.startsWith(ch.title), `第 ${ch.index} 章的偏移没落在标题上`);
  }
  // 首尾相接、覆盖全文，不能有空洞
  assert.equal(chapters[0].offset, 0);
  const last = chapters[chapters.length - 1];
  assert.equal(last.offset + last.length, buf.length);
});

test('正文里提到「第三章」不算标题', () => {
  const buf = Buffer.from(
    ['第一章 初入江湖', '风雪夜归人。'.repeat(94),
     '他想起第三章说过的那句话，于是又翻了一遍那本旧书，越读越觉得心惊。',
     '第二章 客栈遇故人', '孤灯照旧影。'.repeat(94)].join('\n'),
    'utf8',
  );
  const { chapters } = parseChapters(buf, 'utf-8');
  assert.equal(chapters.length, 2, '夹在正文里的那句不该被切成一章');
});

test('识别不出章节时机械分段，并标明未识别', () => {
  const buf = Buffer.from('没有任何章节标记的散文。'.repeat(5000), 'utf8');
  const { chapters, recognized, ruleName } = parseChapters(buf, 'utf-8');
  assert.equal(recognized, false);
  assert.equal(ruleName, 'fallback-chunk');
  assert.ok(chapters.length >= 1);
  assert.ok(chapters[0].title.startsWith('未识别章节'));
  assert.equal(chapters[0].offset, 0);
});

test('有卷标记时建立两级目录', () => {
  const filler = '风雪夜归人。'.repeat(94);
  const buf = Buffer.from(
    [`第一卷 少年游`, `第一章 初入江湖`, filler, `第二章 客栈遇故人`, filler,
     `第二卷 江湖老`, `第三章 雪夜刀光`, filler].join('\n'),
    'utf8',
  );
  const { chapters } = parseChapters(buf, 'utf-8');
  assert.equal(chapters.length, 3);
  assert.equal(chapters[0].volume, '第一卷 少年游');
  assert.equal(chapters[2].volume, '第二卷 江湖老');
});

test('自定义规则完全取代内置规则（规则编辑器走这条）', () => {
  const buf = makeBook(['@@@ 楔子', '@@@ 其一', '@@@ 其二']);
  assert.equal(parseChapters(buf, 'utf-8').recognized, false, '内置规则认不出这种写法');

  const { chapters, recognized } = parseChapters(buf, 'utf-8', [{ name: 'custom', pattern: /^@@@/ }]);
  assert.ok(recognized);
  assert.equal(chapters.length, 3);
  assert.equal(chapters[1].title, '@@@ 其一');
});

test('命中多且均匀的规则，胜过命中少的', () => {
  const buf = Buffer.from(
    ['正文 第一章 开端', '风雪。'.repeat(187), '第二章 承',  '风雪。'.repeat(187),
     '第三章 转', '风雪。'.repeat(187), '第四章 合', '风雪。'.repeat(187)].join('\n'),
    'utf8',
  );
  const { ruleName, chapters } = parseChapters(buf, 'utf-8', BUILTIN_RULES);
  assert.equal(ruleName, 'standard', 'body-prefix 只命中 1 次，不该胜出');
  // 4 不是 3：standard 现在把「正文 …」也认成标题（legado 的 NAMED 那组词）。
  // 原来它只切出后 3 章，**「正文 第一章 开端」连同它下面的正文被整段丢掉了**——
  // buildChapters 从第一处命中开始，命中不到第一章就等于那段内容凭空消失
  assert.equal(chapters.length, 4);
  assert.equal(chapters[0].offset, 0, '第一章必须从文件开头起，不许丢内容');
});

test('规则命中 15 万行时仍能按章节间距评分', () => {
  const gap = 300;
  const hits = Array.from({ length: 150_000 }, (_, i) => ({ text: '标题', byteOffset: i * gap }));
  assert.equal(scoreRule(hits, hits.length * gap), hits.length);
});

// ── 纯数字标题（`1反动派？`）────────────────────────────

const enc = (s: string) => new TextEncoder().encode(s);

test('纯数字开头的标题能切开——真实书库里有这种格式', () => {
  // 《示例书》505 万字原来只切出 2 章，因为它的章节是 `1反动派？` `2准备`
  const body = (n: number) => `${'正文内容。'.repeat(112)}\n`;
  const text = Array.from({ length: 30 }, (_, i) => `${i + 1}第${i + 1}节标题\n${body(i)}`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'bare-number');
  assert.equal(r.chapters.length, 30);
  assert.equal(r.chapters[0].title, '1第1节标题');
});

test('前导零的也认——`01 雁然` 这种写法', () => {
  const text = Array.from(
    { length: 20 },
    (_, i) => `${String(i + 1).padStart(2, '0')} 标题${i}\n${'正文。'.repeat(187)}\n`,
  ).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'bare-number');
  assert.equal(r.chapters.length, 20);
});

test('纯数字章号换卷重排时，前几卷仍按章进入目录', () => {
  // 前两卷接着编号，第三卷从 001 重排，且第三卷比前两卷加起来还长。
  const volumes = [
    { first: 1, count: 2 },
    { first: 3, count: 2 },
    { first: 1, count: 24 },
  ];
  const expected = volumes.flatMap(({ first, count }, i) =>
    Array.from({ length: count }, (_, j) => ({
      title: `${String(first + j).padStart(3, '0')} 标题${i + 1}－${j + 1}`,
      volume: `第${i + 1}卷`,
    })),
  );
  const body = '正文。'.repeat(187);
  const text = expected.map(({ title, volume }, i) =>
    `${expected[i - 1]?.volume === volume ? '' : `${volume}\n`}${title}\n${body}\n`,
  ).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'bare-number');
  assert.deepEqual(r.chapters.map(({ title, volume }) => ({ title, volume })), expected);
});

test('没有卷标题也能接起多组章号，并跳过正文里的数字列表', () => {
  const groups = [[1, 5], [1, 12], [101, 8], [10, 6]];
  const expected = groups.flatMap(([first, count], group) =>
    Array.from({ length: count }, (_, i) => `${first + i} 第${group + 1}组标题`),
  );
  const list = Array.from({ length: 6 }, (_, i) => `${i + 1} 列表条目`).join('\n');
  const body = '正文。'.repeat(300);
  const text = expected.map((title, i) =>
    `${title}\n${body}\n${i === 3 ? `${list}\n${body}\n` : ''}`,
  ).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'bare-number');
  assert.deepEqual(r.chapters.map(({ title }) => title), expected);
});

// 下面四条是「多组拼接」的回归夹具：判据在 `chapter.ts` 的 `ascendingRun`，量与案例见 `docs/lessons.md` 那节。

test('多组拼接不把缩进的数字正文接进目录', () => {
  // 「第1卷 【001】标题」式排版的书：正文段落以全角空格缩进，
  // 行首数字（比分、连击数）会被裸数字规则收成命中，凭编号连成链就能混进目录。
  const numbers = [3, 9, 20, 40, 49, 1, 5, 1, 3, 22, 7, 33, 12, 51, 2, 8, 17, 44, 6, 29, 14, 41, 4, 11, 26, 38, 19, 2, 15, 31];
  let k = 0;
  const lines: string[] = [];
  for (let i = 1; i <= 20; i++) {
    lines.push(`第1卷 【${String(i).padStart(3, '0')}】标题${i}\n`);
    lines.push('正文。'.repeat(60) + '\n');
    for (let j = 0; j < 2 && k < numbers.length; j++) {
      lines.push(`　　${numbers[k]}！\n`);
      k++;
      lines.push('　　这一点我记得很清楚，后来也常想到。\n');
    }
  }
  const r = parseChapters(enc(lines.join('')), 'utf-8');
  assert.equal(r.ruleName, 'volume-only');
  assert.equal(r.chapters.length, 20);
});

test('多组拼接不把章内缩进的小标题切成章节', () => {
  // 真书的章节是「第N章」，章内又有「　　1小节」这种编号小标题。
  // 小标题的编号每章重来一遍，恰好满足多组拼接的形状——但它们不是章。
  const lines: string[] = [];
  for (let c = 1; c <= 10; c++) {
    lines.push(`第${c}章 大标题${c}\n`);
    lines.push('正文。'.repeat(40) + '\n');
    for (let s = 1; s <= 8; s++) {
      lines.push(`　　${s}小节内容标题${s}\n`);
      lines.push('正文。'.repeat(80) + '\n');
    }
  }
  const r = parseChapters(enc(lines.join('')), 'utf-8');
  assert.equal(r.ruleName, 'standard');
  assert.equal(r.chapters.length, 10);
});

test('多组拼接不把「8.1日。」这类数字正文当章', () => {
  // 正文里成段的金额/日期行（`6.5美元。` `8.1日。` …）在无卷标记的书里
  // 会凭「组内编号小步递增」被接进目录：多出来的行必须同时是标题位、且不像数字正文。
  const lines: string[] = [];
  for (let i = 1; i <= 40; i++) {
    if (i === 21) {
      for (const line of ['6.5美元。', '8.1日。', '10.76美元。', '11美元，空平，2222。', '13.28美元。']) {
        lines.push(line + '\n');
        lines.push('正文。'.repeat(200) + '\n');
      }
    }
    if (i >= 21 && i <= 34) continue;
    lines.push(`${i} 标题${i}\n`);
    lines.push('正文。'.repeat(200) + '\n');
  }
  const r = parseChapters(enc(lines.join('')), 'utf-8');
  assert.equal(r.ruleName, 'bare-number');
  assert.equal(r.chapters.length, 26);
  assert.ok(!r.chapters.some((c) => /美元|日。/.test(c.title)));
});

test('跨卷重启的间距超过章节上限时不算换卷', () => {
  // 卷标记之后隔着半兆正文才是数字行（附录/换页），不能被当成「又一卷从 1 开始」。
  const lines: string[] = ['第1卷\n'];
  for (let i = 1; i <= 20; i++) {
    lines.push(`${i} 标题${i}\n`);
    lines.push('正文。'.repeat(200) + '\n');
  }
  lines.push('第2卷\n');
  lines.push('正文。'.repeat(60000) + '\n');
  lines.push('1.2万吨TNT。\n');
  lines.push('正文。'.repeat(200) + '\n');
  lines.push('8亿人民币。\n');
  lines.push('正文。'.repeat(200) + '\n');
  lines.push('15亿人民币。\n');
  const r = parseChapters(enc(lines.join('')), 'utf-8');
  assert.equal(r.ruleName, 'bare-number');
  assert.equal(r.chapters.length, 20);
});

test('正文里的日期和时刻不会被当成章节', () => {
  // 《示例书甲》的「1994年12月14日，日本关东地区」、
  // 《示例书乙》的「5点半，我领着嘉琪出了门」——两本都因此被误判过
  const lines = [
    '1994年12月14日，日本关东地区，群马县。',
    '5点半，我领着嘉琪出了门，外面竟开始下雨。',
    '20瓶香槟很快就倒完了。',
    '250！？',
    '10月8日',
    '7点不到的时候我到了学校。',
  ];
  const text = lines.map((l) => `${l}\n${'正文。'.repeat(187)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.notEqual(r.ruleName, 'bare-number', `被 bare-number 误切成 ${r.chapters.length} 章`);
});

test('连续编号中间的数字正文留在原章，点分标题仍可分章', () => {
  const prose = ['3.14％，跌停了！', '4.20 公里', '05:30', '5,012.34', '2024-06-12', '5012.34！'];
  const body = '正文。'.repeat(187);
  for (const [separator, expectedRule] of [['. ', 'num-sep'], [' ', 'bare-number']]) {
    const titles = [`1${separator}相遇`, '2.1 归来', `6${separator}回家`, `7${separator}背影`, `8${separator}尾声`];
    const text = titles.map((title, i) => [
      title, body, ...(i === 1 ? prose.flatMap((line) => [line, body]) : []),
    ].join('\n') + '\n').join('');
    const bytes = Buffer.from(text);
    const result = parseChapters(bytes, 'utf-8');

    assert.equal(result.ruleName, expectedRule);
    assert.deepEqual(result.chapters.map(({ title }) => title), titles);
    assert.deepEqual(result.chapters.map(({ offset }) => offset), titles.map((title) => bytes.indexOf(title)));
    const { offset, length } = result.chapters[1];
    const secondChapter = bytes.toString('utf8', offset, offset + length);
    for (const line of prose) assert.ok(secondChapter.includes(line), line);
  }
});

test('内置规则不把章节引用切成章，自定义规则仍可指定该行', () => {
  const body = '正文。'.repeat(187);
  for (const unit of ['章', '节']) {
    const titles = [`第一${unit} 相遇`, `第三${unit} 里世界`, `第五${unit} 尾声`];
    const references = [`第二${unit}里，她说起往事。`, `第四${unit}写到，门突然开了`];
    const lines = [titles[0], references[0], titles[1], references[1], titles[2]];
    const text = Buffer.from(lines.map((line) => `${line}\n${body}\n`).join(''));

    const automatic = parseChapters(text, 'utf-8');
    assert.deepEqual(automatic.chapters.map(({ title, offset }) => [title, offset]),
      titles.map((title) => [title, text.indexOf(title)]));
    const custom = parseChapters(text, 'utf-8', [{ name: 'custom', pattern: new RegExp(`^第.${unit}`) }]);
    assert.deepEqual(custom.chapters.map(({ title }) => title), lines);
  }
});

test('小数编号后以元开头的标题仍能分章，金额留在正文里', () => {
  const titles = ['1．1　起航', '2．1　抵达', '2．2　元素重组', '2．3　回归', '4．1　再会', '6．1　转折', '8．1　结局'];
  const body = '正文。'.repeat(187);
  const amounts = ['3.50元就可以买到', '3,345,678.90 美元是最终报价', '5.50 元，刚好带够了', '7.50 塊錢就行'];
  const text = Buffer.from(titles.map((title, i) => [
    title, body, ...(i === 3 ? amounts.flatMap((line) => [line, body]) : []),
  ].join('\n') + '\n').join(''));
  const r = parseChapters(text, 'utf-8');

  assert.equal(r.ruleName, 'num-sep');
  assert.deepEqual(r.chapters.map(({ title, offset }) => [title, offset]),
    titles.map((title) => [title, text.indexOf(title)]));
});

test('片尾字幕不触发按卷分段，带空白分隔的卷名仍可识别', () => {
  const body = '正文。'.repeat(187);
  const endings = ['第一集终。', '【第二集終】', '第三集终'];
  const text = enc([body, ...endings.flatMap((line) => [line, body])].join('\n'));
  assert.equal(parseChapters(text, 'utf-8').ruleName, 'fallback-chunk');

  const titles = ['第一集 终', '第二集 终极之战'];
  const withVolumes = enc(titles.map((title) => `${title}\n${body}\n`).join(''));
  const r = parseChapters(withVolumes, 'utf-8');
  assert.equal(r.ruleName, 'volume-only');
  assert.deepEqual(r.chapters.map(({ title }) => title), titles);
});

test('数字乱跳的不算章节——序号必须连得成递增序列', () => {
  // 这是把「真章节」和「正文里的数字」分开的唯一判据
  const nums = [3, 1994, 7, 250, 12, 5, 88, 2, 41, 6];
  const text = nums.map((n) => `${n}某句话\n${'正文。'.repeat(187)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.notEqual(r.ruleName, 'bare-number');
});

test('「第N章」格式优先，不会被 bare-number 抢走', () => {
  const text = Array.from(
    { length: 20 },
    (_, i) => `第${i + 1}章 标题${i}\n${'正文。'.repeat(187)}\n`,
  ).join('');
  assert.equal(parseChapters(enc(text), 'utf-8').ruleName, 'standard');
});

test('命中太少不算——宁可整本一章，也不能乱切', () => {
  // 切错了用户看到的是一本被剁碎的书，比整本一章更难受
  const text = `1开头\n${'正文。'.repeat(200)}\n2结尾\n${'正文。'.repeat(200)}\n`;
  const r = parseChapters(enc(text), 'utf-8');
  assert.notEqual(r.ruleName, 'bare-number');
});

test('`一、神仙醋` 这种顿号序号能切开', () => {
  // 《示例书甲》《示例书乙》都是这个格式。行首序号紧跟顿号是很强的信号，
  // 正文句子极少这么起头
  const cn = '一二三四五六七八九十'.split('');
  const text = cn.map((n, i) => `${n}、标题${i}\n${'正文内容。'.repeat(112)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'num-sep');
  assert.equal(r.chapters.length, 10);
  assert.equal(r.chapters[0].title, '一、标题0');
});

// ── 从 legado 的 txtTocRule.json 搬过来的那批格式 ──────────────
// 每条都对应一类真实存在的 txt 写法。规则来源见 chapter.ts 里 BUILTIN_RULES 的注释

/*
 * 造一本书：每行当一个标题，后面跟一段正文。
 *
 * **正文要够长**（560 字）：一章不到 500 字会被 `buildChapters` 并进上一章，
 * 而那正是这些测试要区分的东西——夹具比真实的书短一个量级的话，
 * 量到的就不是真实那条路（真实库里每章中位数 3200 字）。
 *
 * ⚠️ **卷标题后面不跟正文**：卷头下面紧跟着就是第一章，真实的书就是这么排的。
 * 跟了的话第一处章节命中之前就攒够 1 KB，`buildChapters` 会给它立一章「前言」，
 * 于是「卷不算章」那条测试莫名其妙多出一章——**夹具的锅，不是代码的**。
 */
const book = (lines: string[]) =>
  enc(lines.map((l) => (纯卷头(l) ? l : `${l}\n${'正文内容。'.repeat(112)}`)).join('\n'));

/** 只有「第一卷 少年游」这种**光是卷头**的行才不跟正文。
 *  ⚠️ 「第Ⅰ卷 梦开始的地方 第001章 降临」是卷和章写在同一行，它是章，要跟正文——
 *  第一版漏了这一条，那本书一个字正文都没有，当场掉进机械分段。 */
const 纯卷头 = (l: string) => /^第.{1,6}[卷部集篇]/.test(l) && !l.includes('章');

for (const [what, lines, rule] of [
  ['序章/楔子这种无编号标题', ['序章 人生若只如初见', '第一章 起', '第二章 承', '第三章 转'], 'standard'],
  ['量词在前的 `章一`', ['章一 初入江湖', '章二 客栈', '章三 雪夜', '章四 刀光'], 'unit-first'],
  ['`分节阅读_N`（下载来的 txt 极常见）', ['某书分节阅读_1', '某书分节阅读_2', '某书分节阅读_3', '某书分节阅读_4'], 'split-read'],
  ['`书名（12）`', ['示例书甲乙（1）', '示例书甲乙（2）', '示例书甲乙（3）', '示例书甲乙（4）'], 'title-num'],
  ['`☆、重生`（晋江系）', ['☆、重生', '☆、入宫', '☆、封妃', '☆、殉情'], 'star-title'],
  ['`Part 1`', ['Part 1 起源', 'Part 2 觉醒', 'Part 3 归途', 'Part 4 终焉'], 'chapter-en'],
  // num-sep 带 ascendingRun 判据，至少要 5 处命中才作数，所以这条给 6 章
  ['`1.反动派`', ['1.反动派', '2.准备', '3.出发', '4.归来', '5.再战', '6.终局'], 'num-sep'],
] as const) {
  test(`legado 规则：${what}`, () => {
    const r = parseChapters(book([...lines]), 'utf-8', BUILTIN_RULES);
    assert.equal(r.ruleName, rule);
    assert.equal(r.chapters.length, lines.length);
    assert.equal(r.chapters[0].title, lines[0]);
  });
}

test('中文数字序号也要能判递增——`一、` 那批不能因为读不出数字就免检', () => {
  // leadingNumber 认不出中文数字的话，`一、二、三…` 全是 NaN，
  // ascendingRun 就等于没跑，num-sep 会退回「只要格式像就收」
  const good = ['一、起', '二、承', '三、转', '四、合', '五、终', '六、余'];
  const r = parseChapters(book(good), 'utf-8', BUILTIN_RULES);
  assert.equal(r.ruleName, 'num-sep');
  assert.equal(r.chapters.length, 6);

  // 序号乱跳的是正文里的巧合，不是章节
  const bad = ['三十、他说', '五、我想', '一百、那天', '二、后来', '八十、于是', '七、结果'];
  assert.equal(parseChapters(book(bad), 'utf-8', BUILTIN_RULES).recognized, false);
});

test('`书名 序号` 要求书名部分一致，否则正文里的短句会被当章节', () => {
  const same = ['示例书甲乙1', '示例书甲乙2', '示例书甲乙3', '示例书甲乙4'];
  const r = parseChapters(book(same), 'utf-8', BUILTIN_RULES);
  assert.equal(r.ruleName, 'title-num');
  assert.equal(r.chapters.length, 4);

  // 《示例书》就栽在这里：正文里的属性面板被当成了章节标题
  const junk = ['水元素1', '风元素3', '地2', '光5', '法力10', '火3'];
  assert.equal(parseChapters(book(junk), 'utf-8', BUILTIN_RULES).recognized, false);
});

test('光有「序章/番外/后记」不算章节结构，必须至少有一处带编号的第N章', () => {
  // 《示例书甲》《示例书乙》《示例书丙》都栽在这里
  const onlyNamed = ['番外：长生学画', '番外：紫颜刺绣', '番外：紫府主顾', '番外：梨园新人'];
  assert.equal(parseChapters(book(onlyNamed), 'utf-8', BUILTIN_RULES).recognized, false);

  // 有编号的话，序章就作为补充一起收进来——这才是加 NAMED 的本意
  const mixed = ['序章 人生若只如初见', '第一章 起', '第二章 承', '番外 后来的事'];
  const r2 = parseChapters(book(mixed), 'utf-8', BUILTIN_RULES);
  assert.equal(r2.ruleName, 'standard');
  assert.deepEqual(r2.chapters.map((c) => c.title), mixed);
});

test('「楔子/番外/前言」后面跟普通汉字的是正文，不是标题', () => {
  // 抽样真实书库时撞出来的：《示例书甲》的「前言不搭后语的一句话，
  // 这是祝觉故意这么发的。」、《示例书乙》的「扉页上写的是歪歪斜斜的两个字，雪阳。」
  // 都被 NAMED 那一支收成了章节。legado 原规则的 `.{0,30}$` 拦不住（这两句才二十来字），
  // 靠的是「后面必须跟行尾/空白/标点/序号」这个前瞻
  const real = ['楔子', '楔子 秀吉的野望', '番外：', '终章 无限的旅路', '尾声（一）兄弟', '番外一'];
  const prose = [
    '前言不搭后语的一句话，这是祝觉故意这么发的。',
    '扉页上写的是歪歪斜斜的两个字，雪阳。',
    '序言中提到的那个人后来再没出现过。',
  ];
  for (const t of [...real, ...prose]) {
    const r = parseChapters(book(['第一章 起', t, '第二章 承', '第三章 转', '第四章 合']), 'utf-8', BUILTIN_RULES);
    assert.equal(
      r.chapters.some((c) => c.title === t),
      real.includes(t),
      `「${t}」${real.includes(t) ? '该收' : '该拒'}`,
    );
  }
});

test('`※※※` 这类分隔线不是标题——符号后面得有能读的字', () => {
  // 不加前瞻的话《示例书甲》被切成 126 章、每一章都叫「※※※」，而且这种误判会
  // 盖过真规则：《示例书乙》被切成 191 段、《示例书丙》499 段，全是场景分隔线。
  // 「章节数变多」根本不等于「切对了」——判据得看标题本身像不像目录
  const dividers = ['※※※', '◇◇◇◇', '★★★'];
  for (const d of dividers) {
    const r = parseChapters(book(['第一章 起', d, '第二章 承', d, '第三章 转', '第四章 合']), 'utf-8', BUILTIN_RULES);
    assert.ok(!r.chapters.some((c) => c.title === d), `「${d}」是分隔线，不该成章`);
  }
  // 真的星标题还要认得
  const real = ['☆、重生', '☆、入宫', '☆、封妃', '☆、殉情'];
  const r2 = parseChapters(book(real), 'utf-8', BUILTIN_RULES);
  assert.equal(r2.ruleName, 'star-title');
  assert.deepEqual(r2.chapters.map((c) => c.title), real);
});

test('markdown 标题前缀要剥掉——有的下载源直接导出成 md', () => {
  // 全库 19 本这么写，都是大书：最典型的《示例书》19MB 有 1603 处 `# 第一章 新生【修】`。
  // 不剥的话行首是 `#`，所有规则的 `^第` 一律匹配不上，整本掉进机械分段
  const r = parseChapters(book(['# 第1章 忧国忧民', '# 第2章 我要的是陆逊', '## 第3章 好大', '# 第4章 收尾']), 'utf-8', BUILTIN_RULES);
  assert.equal(r.ruleName, 'standard');
  assert.deepEqual(r.chapters.map((c) => c.title), ['第1章 忧国忧民', '第2章 我要的是陆逊', '第3章 好大', '第4章 收尾']);
  assert.equal(r.chapters[0].offset, 0, '`#` 那几个字节仍然算在这一章里');
});

test('罗马数字卷号 / 段N / 〔一〕标题 / 第N幕', () => {
  const cases: Array<[string, string[], string]> = [
    // 《示例书》6.1MB，985 章全靠这个
    ['罗马数字卷', ['第Ⅰ卷 梦开始的地方 第001章 降临', '第Ⅰ卷 梦开始的地方 第002章 酒吧',
      '第Ⅱ卷 迷路的死神 第087章 疯狂', '第Ⅱ卷 迷路的死神 第088章 苏醒'], 'volume-chapter'],
    // 《示例书甲》395 处、《示例书乙》261 处，全库只有这两本用，零误伤
    ['段N', ['段一 廷杖', '段二 卖笑', '段三 手枪', '段四 夜行'], 'unit-first'],
    // 《示例书》220 处
    ['〔一〕标题', ['〔一〕桃花带杀', '〔二〕隐于陈塘风月', '〔三〕盘算', '〔四〕夜访'], 'bracket-lead'],
    // 《示例书甲》11.3MB，1467 处
    ['第N幕', ['第一幕 梦中人', '第二幕 苏菲的世界', '第三幕 远行', '第四幕 归来'], 'mu'],
  ];
  for (const [what, lines, rule] of cases) {
    const r = parseChapters(book(lines), 'utf-8', BUILTIN_RULES);
    assert.equal(r.ruleName, rule, what);
    assert.equal(r.chapters.length, lines.length, what);
  }
});

test('「第N幕」单独成规则，不并进 standard 的量词', () => {
  // 全库 206 本行首出现「第N幕」，真假参半：《示例书甲》1467 处是真章节，
  // 《示例书乙》的「第一幕徐徐在他眼前消散」是正文。并进 UNIT 会往切得好的书里
  // 塞假章节；单独成规则则由打分决定，有真「第N章」的书天然赢过它
  const mixed = ['第一章 起', '第一幕，在此终结。', '第二章 承', '第三章 转', '第四章 合'];
  const r = parseChapters(book(mixed), 'utf-8', BUILTIN_RULES);
  assert.equal(r.ruleName, 'standard');
  assert.ok(!r.chapters.some((c) => c.title.includes('在此终结')));
});

test('「第N回合」判为正文——这是量出来的取舍，不是想当然', () => {
  // 全库普查：8172 本里有 514 本行首出现「第N回合」，其中 **513 本是正文**
  // （体育、卡牌、打斗小说：「第二回合比赛。」「第一回合，李白胜。」），
  // 只有《示例书甲》拿它当章节单位。所以 `回(?![合来事去])` 保的是 513 本。
  // 那种书可以让用户在章节规则编辑器里单独设一条——那个功能就是干这个的
  const prose = ['第一章 起', '第二回合比赛。', '第二章 承', '第三章 转', '第四章 合'];
  const r = parseChapters(book(prose), 'utf-8', BUILTIN_RULES);
  assert.deepEqual(r.chapters.map((c) => c.title), ['第一章 起', '第二章 承', '第三章 转', '第四章 合']);
});

test('legado 的负向断言：「第三部分」「第二节课」不是章节', () => {
  // 这几个字后面不加断言的话，正文里一提到就会被切一刀。
  // 断言集抄自 legado：节(?!课) 回(?![合来事去]) 等等
  for (const noise of ['第三部分是这样的', '他上了第二节课', '两人打到第五回合']) {
    const r = parseChapters(book(['第一章 起', noise, '第二章 承', '第三章 转']), 'utf-8', BUILTIN_RULES);
    assert.equal(r.chapters.length, 3, `「${noise}」不该被当成章节`);
    assert.deepEqual(r.chapters.map((c) => c.title), ['第一章 起', '第二章 承', '第三章 转']);
  }
});

test('卷不算章：卷集部篇留给 VOLUME_RULES，否则两级目录会塌成一级', () => {
  // legado 的「目录」规则把卷集部篇和章并在一起收，那是因为它没有独立的卷概念。
  // 我们有，所以 UNIT 里故意不放这四个字
  const r = parseChapters(
    book(['第一卷 少年游', '第一章 起', '第二章 承', '第二卷 江湖老', '第三章 转']),
    'utf-8',
    BUILTIN_RULES,
  );
  assert.deepEqual(r.chapters.map((c) => c.title), ['第一章 起', '第二章 承', '第三章 转']);
  assert.equal(r.chapters[0].volume, '第一卷 少年游');
  assert.equal(r.chapters[2].volume, '第二卷 江湖老');
});

test('`【一·六个传说】` 这种方括号序号能切开', () => {
  // 已有的 bracket 规则要求括号里带「章/节/回」，有一种写法没有
  const cn = '一二三四五六'.split('');
  const text = cn.map((n, i) => `【${n}·标题${i}】\n${'正文内容。'.repeat(112)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'bracket-num');
  assert.equal(r.chapters.length, 6);
});

test('正文里的顿号列举不会被当成章节——守的是 num-sep 自己那条 `.{0,30}`', () => {
  // ⚠️ **这条测试写坏过三次，每次都是「断言在，但什么都没守住」。**
  // 三次的形状值得记下来，它们是「恒真断言」的三种典型死法：
  //
  //   一、**断言名指向一条不存在的规则**。原来写的是 `dun-num`，而那条早并进了
  //       `num-sep`，于是 `notEqual` 拿一个谁都不会返回的字符串去比，恒真。
  //   二、**样本没资格参赛**。改成 `num-sep` 之后依然恒真：原样本只有三行
  //       两百来字节，任何规则都过不了 `MIN_MEAN_CHAPTER_BYTES`，`ruleName`
  //       永远是 `fallback-chunk`，跟长度上限毫无关系。
  //   三、**挡住它的根本是另一条规矩**。把样本放大、序号也递增之后，长句仍然
  //       被拒——但拒它的是候选标题的 `MAX_TITLE_LEN = 40`（那条另有
  //       四条测试守着），不是 num-sep 的 `.{0,30}`。破坏 `.{0,30}` 照样全绿。
  //
  // 所以标题长度必须落在**只有 `.{0,30}` 说了算**的那个窗口里：
  // 序号 `N、` 之后超过 31 个字（num-sep 拒），而整行仍短于 40（MAX_TITLE_LEN 不管）。
  // 实测边界就在这儿：后缀 30 字 → num-sep 拿下，后缀 32 字 → 被拒。
  const body = '正文内容。'.repeat(400);
  const chapters = (title: (i: number) => string) =>
    Array.from({ length: 8 }, (_, i) => `${title(i)}\n${body}`).join('\n');
  const run = (suffixLen: number) =>
    parseChapters(
      // 序号必须**照样递增**：全写成 `1、` 的话是 `mostlyAscending` 挡掉的，
      // 长度上限又没参与，测试再一次变成恒真的
      enc(chapters((i) => `${i + 1}、${'一二三四五六七八九十'.repeat(56).slice(0, suffixLen)}`)),
      'utf-8',
    ).ruleName;

  // 正向对照：窗口下沿，num-sep 必须拿得下——没有这一半，
  // 「没被收走」既可能是长度上限干的，也可能是样本压根没资格参赛
  assert.equal(run(30), 'num-sep', '后缀 30 字（整行 32）应当被 num-sep 收走');

  // 真正要守的：只多两个字，越过 `.{0,30}` 但仍在 MAX_TITLE_LEN 之内
  assert.notEqual(run(32), 'num-sep', '后缀 32 字（整行 34）越过了 num-sep 的长度上限');
});

// ── splitLines 的分块解码（性能改造的正确性守卫）────────────

test('分块解码和逐行解码结果完全一致', () => {
  // splitLines 是章节偏移量的来源——错一个字节整本正文都读偏。
  // 改成分块解码之后，用「逐行解码」这个朴素实现当对照
  const naive = (buf: Uint8Array, encoding: 'utf-8') => {
    const dec = new TextDecoder(encoding);
    const out: Array<{ text: string; byteOffset: number }> = [];
    let start = 0;
    for (let i = 0; i <= buf.length; i++) {
      if (i === buf.length || buf[i] === 0x0a) {
        out.push({ text: dec.decode(buf.subarray(start, i)), byteOffset: start });
        start = i + 1;
      }
    }
    return out;
  };

  for (const text of [
    '',
    '只有一行没有换行',
    '第一行\n第二行\n',
    '\n\n\n连着三个空行在前面',
    `${'长行'.repeat(5000)}\n短行\n`,
    // 跨过 1MB 分块边界：块边界处的行不能被算两次或漏掉
    Array.from({ length: 3000 }, (_, i) => `第 ${i} 行，${'填充'.repeat(280)}`).join('\n'),
  ]) {
    const buf = new TextEncoder().encode(text);
    assert.deepEqual(
      splitLines(buf, 'utf-8').map((l) => [l.byteOffset, l.text]),
      naive(buf, 'utf-8').map((l) => [l.byteOffset, l.text]),
      `不一致：${JSON.stringify(text.slice(0, 30))}…（${buf.length} 字节）`,
    );
  }
});

test('跨解码批次保留上一行是否为空及标题的字节位置', () => {
  const title = '　　# 第一章 起';
  const blockBytes = 1 << 20;
  for (const separator of ['\n', '\n\n']) {
    const prefix = '正文'.repeat(Math.floor((blockBytes - separator.length) / 6));
    const padding = 'x'.repeat(blockBytes - Buffer.byteLength(prefix + separator));
    const buf = Buffer.from(prefix + padding + separator + title, 'utf8');
    let heading: { text: string; byteOffset: number; headingShape?: boolean } | undefined;
    parseChapters(buf, 'utf-8', [{
      name: 'custom',
      pattern: /^第一章/,
      refine(hits) {
        [heading] = hits;
        return hits;
      },
    }]);
    assert.deepEqual(heading, {
      text: '第一章 起',
      byteOffset: blockBytes,
      headingShape: separator.length === 2,
    });
  }
});

test('GBK 下的字节偏移仍然对得上', () => {
  // 中文在 gb18030 里是两字节，字符位置和字节位置不等。
  // 分块解码要是按字符数算偏移，这里就会错
  const lines = splitLines(GBK_SAMPLE, 'gb18030');
  for (const l of lines) {
    if (!l.text) continue;
    const back = new TextDecoder('gb18030').decode(
      GBK_SAMPLE.subarray(l.byteOffset, l.byteOffset + Buffer.byteLength(l.text, 'utf8')),
    );
    assert.ok(back.startsWith(l.text[0]), `偏移 ${l.byteOffset} 处读到的不是这一行`);
  }
});

// ── 卷号在前 / 卷名夹中间（真实书库逼出来的）────────────

test('`卷一 卷土重来 第1章 人生无常` —— 卷号在「卷」后面', () => {
  // 原有的 volume-chapter 要求「第一卷」，这种写法一行都认不出来，
  // 三本 9.4MB、8.3MB、7.1MB 的书全掉进机械分段
  const text = Array.from(
    { length: 30 },
    (_, i) => `卷一 卷土重来 第${i + 1}章 标题${i}\n${'正文内容。'.repeat(112)}\n`,
  ).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'volume-first-chapter');
  assert.equal(r.chapters.length, 30);
});

test('`第一集 误入天庭 第一章 紫炎心` —— 「集」也是卷，且卷名夹在中间', () => {
  // 两处放宽缺一不可：字符类要有「集」，中间要允许卷名
  const cn = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const text = cn
    .map((n, i) => `第一集 误入天庭 第${n}章 标题${i}\n${'正文内容。'.repeat(112)}\n`)
    .join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'volume-chapter');
  assert.equal(r.chapters.length, 10);
});

test('紧挨着的 `第一卷第一章` 仍然认（放宽不能把老格式弄丢）', () => {
  const cn = ['一', '二', '三', '四', '五', '六', '七', '八'];
  const text = cn.map((n, i) => `第一卷第${n}章\n${'正文。'.repeat(187)}\n`).join('');
  assert.equal(parseChapters(enc(text), 'utf-8').ruleName, 'volume-chapter');
});

test('只在书末尾撞上几行的规则一律作废——否则前面整本书会凭空消失', () => {
  // 实测：《示例书》6.7MB，num-sep 只命中 4 行且全挤在 6.628M 处
  // （正文里的条件列表「一、朱元璋交出……」）。buildChapters 从第一处命中开始切，
  // **前面 6.6MB 不进任何章节**，而界面上显示「识别出 4 章」，看不出丢了东西。
  // 光看平均章长拦不住：那 4 行间隔 72/48/54 字节加一个 373KB 尾巴，平均反而只有 93KB
  const body = '正文内容。'.repeat(20_000); // 前面一大段没有任何标题
  const text = `${body}\n一、第一个条件\n二、第二个条件\n三、第三个条件\n四、第四个条件\n${'收尾。'.repeat(500)}`;
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.recognized, false, '这种命中不该被当成识别成功');
  assert.equal(r.ruleName, 'fallback-chunk');
  // 机械分段必须把整本都覆盖到，一个字节都不能漏
  const total = enc(text).length;
  assert.equal(r.chapters[0].offset, 0, '兜底分段要从文件开头切起');
  const last = r.chapters[r.chapters.length - 1];
  assert.equal(last.offset + last.length, total, '最后一段要盖到文件末尾');
});

test('正常书开头那点前言不算「命中太靠后」', () => {
  // 判据是「第一处命中在文件前一半」，别把「有个几 KB 简介」的正常书也拦掉
  const preface = '内容简介：'.repeat(200);
  const text =
    preface +
    '\n' +
    Array.from({ length: 20 }, (_, i) => `第${i + 1}章 标题\n${'正文。'.repeat(187)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.ruleName, 'standard');
  // 21 = 前言 + 20 章。开头那 3 KB 简介不属于任何一章，原来读不到
  assert.equal(r.chapters.length, 21);
  assert.equal(r.chapters[0].title, '前言');
  assert.equal(r.chapters[0].offset, 0);
});

test('第一章之前的正文要立成「前言」，不能凭空消失', () => {
  // 远超 1 KB，但要留在文件前一半以内：「第一处命中不能超过半本」那条安全阀
  // 是防「规则只在书末尾撞上几行」的，跟前言无关，别把它一起测崩
  const lead = '这本书的开头有一大段没有标题的正文。'.repeat(60);
  const text = lead + '\n' + Array.from({ length: 8 }, (_, i) => `第${i + 1}章 标题\n${'正文。'.repeat(187)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.chapters.length, 9);
  assert.equal(r.chapters[0].title, '前言');
  assert.equal(r.chapters[0].offset, 0);
  // 每一章首尾相接，整本书一个字节都不落在章节之外
  let cursor = 0;
  for (const c of r.chapters) {
    assert.equal(c.offset, cursor, `第 ${c.index} 章要紧接上一章`);
    cursor += c.length;
  }
  assert.equal(cursor, enc(text).length, '所有章节加起来必须等于整个文件');
});

test('开头只有书名作者那两行时不要多此一举建前言', () => {
  const text = '《某本书》 作者：某人\n\n' + Array.from({ length: 8 }, (_, i) => `第${i + 1}章 标题\n${'正文。'.repeat(187)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.chapters.length, 8);
  assert.equal(r.chapters[0].title, '第1章 标题');
});

test('标题行写了两遍时，去掉前面那个空壳', () => {
  // 真实书库里 13 本、共 1124 处：文件里是「第1章 XXX\n第1章 XXX\n正文……」。
  // 不去重的话目录里每个标题出现两次，点开前一个是二三十字节的空壳。
  // 一本 597「章」里 291 处是这样。
  const text = Array.from({ length: 8 }, (_, i) =>
    `第${i + 1}章 标题${i + 1}\n第${i + 1}章 标题${i + 1}\n${'正文。'.repeat(400)}\n`).join('');
  const r = parseChapters(enc(text), 'utf-8');
  assert.equal(r.chapters.length, 8, '重复的标题行不该各自成章');
  assert.equal(r.chapters[0].title, '第1章 标题1');
  // 章节要从**真正的正文**那一行开始，不是从被重复的标题开始
  assert.ok(r.chapters[0].length > 1000, '首章不能是个几十字节的空壳');

  // **真的有两章同名时不能合并**——判据是「中间只隔了几十字节」
  const far = `第一章 同名\n${'正文。'.repeat(400)}\n第一章 同名\n${'正文。'.repeat(400)}\n`;
  assert.equal(parseChapters(enc(far), 'utf-8').chapters.length, 2, '隔着一整章正文的同名章要各算一章');
});

test('大半的「章」只有几十字节时，这条规则作废', () => {
  // 平均数拦不住这一类：少数几个真章会把它拽上去。实测一本互动小说
  // 270 万字被切成 1949 章（正文里的选项行「【1、《某书》】」被当成标题），
  // 其中 1489 章短于 200 字节，而**平均每章 1389 字节**——高高越过了下限。
  //
  // 夹具要照着那个形状造：**平均值合格、中位数不合格**。
  // 60 条几十字节的选项行 + 20 段上万字节的真正文，用的是同一条规则
  // （真书里那些选项和真章节恰好都是【N、xxx】的写法）。
  // 第一版夹具没做到这一点，被「平均值太小」那条先拦掉了——
  // 于是把中位数判据去掉测试照样绿，**一条永远绿的断言等于没有断言**。
  const tiny = Array.from({ length: 60 }, (_, i) => `【${i + 1}、选项】
短。
`).join('');
  const big = Array.from({ length: 20 }, (_, i) => `【${i + 1}、正经段落】
${'正文。'.repeat(3000)}
`).join('');
  const r = parseChapters(enc(tiny + big), 'utf-8');
  const lens = r.chapters.map((c) => c.length).sort((a, b) => a - b);
  assert.ok(lens[lens.length >> 1] >= 200, `中位章长只有 ${lens[lens.length >> 1]} 字节，说明按选项行切碎了`);
  assert.ok(r.chapters.length < 60, `切了 ${r.chapters.length} 章，60 条选项行显然被当成了标题`);
});

test('太短的章并进上一章，而且一个字节都不丢', () => {
  const 正文 = '正文内容。'.repeat(150);          // 750 字，稳稳越过 500 字的门槛
  const 碎片 = '选项：';                          // 假标题后面几乎没有东西
  const text = [
    `第一章 起\n${正文}`,
    // 下面这三行是正文里的选项列表被当成了标题——真实库里那本互动小说
    // 1949 章里 1489 章短于 200 字节，就是这么来的
    `第二章 承\n${碎片}`,
    `第三章 转\n${碎片}`,
    `第四章 合\n${正文}`,
  ].join('\n');
  const buf = new TextEncoder().encode(text);
  const r = parseChapters(buf, 'utf-8', BUILTIN_RULES);

  assert.deepEqual(
    r.chapters.map((c) => c.title),
    ['第一章 起', '第四章 合'],
    '两个碎片该并进第一章，而不是各占一章',
  );

  /*
   * **这条才是判据。** 只钉「章数变少」的话，把合并写成「短的直接扔掉」
   * 也能全绿——而那会真的吃掉正文。章节必须首尾相接、盖满整个文件。
   */
  let 走到 = 0;
  for (const c of r.chapters) {
    assert.equal(c.offset, 走到, `第 ${c.index + 1} 章没接上上一章的末尾`);
    走到 = c.offset + c.length;
  }
  assert.equal(走到, buf.length, '章节没盖满整个文件——有正文被吃掉了');

  // 并进去的那一章里，两个碎片和它们的假标题都还在
  const 第一章 = new TextDecoder().decode(buf.subarray(0, r.chapters[1].offset));
  assert.ok(第一章.includes('第二章 承') && 第一章.includes('第三章 转'),
    '假标题该变回正文的一部分，不是被删掉');
});

test('正常长度的章一个都不并', () => {
  const 正文 = '正文内容。'.repeat(150);
  const text = ['第一章 起', '第二章 承', '第三章 转'].map((t) => `${t}\n${正文}`).join('\n');
  const r = parseChapters(new TextEncoder().encode(text), 'utf-8', BUILTIN_RULES);
  assert.equal(r.chapters.length, 3, '够长的章不该被并——不然这条合并就是在毁目录');
});

test('连着一大串碎片：并到 500 字就收口，不是全并成一块', () => {
  // 1489 章短于 200 字节那种书的缩影：40 个 100 字左右的碎片连在一起。
  // 全并成一块的话是一个 4000 字的巨章，比切碎了还难读
  const 碎片 = '短。'.repeat(50);   // 100 字
  const text = Array.from({ length: 40 }, (_, i) => `第${i + 1}节\n${碎片}`).join('\n');
  const buf = new TextEncoder().encode(text);
  const r = parseChapters(buf, 'utf-8', BUILTIN_RULES);

  assert.ok(r.chapters.length >= 5 && r.chapters.length <= 12,
    `40 个碎片该并成七八章，实际 ${r.chapters.length} 章`);
  // 除了最后一章（它后面没东西可并），每一章都要真的够长
  for (const c of r.chapters.slice(0, -1)) {
    assert.ok(c.length >= 500 * 3, `「${c.title}」只有 ${c.length} 字节，没到 500 字`);
  }
  let 走到 = 0;
  for (const c of r.chapters) { assert.equal(c.offset, 走到); 走到 = c.offset + c.length; }
  assert.equal(走到, buf.length, '章节没盖满整个文件');
});

// ── 「第N<标记>」的句子样命中：判的是标记归属 + 排版形状，不是句子本身 ──
// 形状照真实 txt：正文段以「　　」起头、一章接一章连着排；章标题顶格、前面一个空行。
// 这两个形状在真实库里是判据之外的独立证据——被这条判据去掉的 506 条抽样里 506 条缩进、0 条顶格，
// 而它没动的 1284 条里 98% 顶格、99% 前面是空行。

/** 一本「章为单位、正文里挂着比赛进程句」的竞技文 */
function 竞技文(进程句: string[]): Buffer {
  const 正文 = '他运球过半场，抬手就是一个三分。'.repeat(60);
  const out: string[] = [];
  for (let i = 1; i <= 12; i++) {
    out.push('', `第${i}章 第${i}轮`, 正文);
    for (const 句 of 进程句) {
      out.push('　　' + 句, 正文);
    }
  }
  return Buffer.from(out.join('\n'), 'utf8');
}

const 比赛进程 = ['第一节打完，两队打成28平。', '第二节，双方都换上了替补阵容。'];

test('章为单位的书里，夹在正文中的「第一节打完，两队打成28平。」不再当章节边界', () => {
  const r = parseChapters(竞技文(比赛进程), 'utf-8', BUILTIN_RULES);
  assert.equal(r.ruleName, 'standard');
  assert.equal(r.chapters.length, 12, '22 处比赛进程句不该切成章');
  assert.ok(!r.chapters.some((c) => c.title.includes('打完')), '假标题不该出现在目录里');
});

test('同一句写成顶格就不吞了——宁可少切，也不吃掉看着像标题的行', () => {
  // 代价是全库放回 6 条（这 214 本上净去掉从 4046 变 4040）；买回来的是
  // 「书签 / 划线 / 进度锚着的那一章不会凭空消失」——那几样重扫恢复不了
  const 顶格版 = 竞技文(比赛进程).toString('utf8').replace(/　　(第[一二]节)/g, '$1');
  const r = parseChapters(Buffer.from(顶格版, 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.ok(r.chapters.some((c) => c.title.includes('打完')), '顶格的行被当正文吞掉了');
});

test('但「节」是这本书的章节单位时，缩进的句子样标题也不许丢', () => {
  // 那种书的形状：整本书都叫「第N节 …」，其中几条自带逗号句号。
  // 故意写成缩进的——保住它们的只剩「归属」这一半，不是形状那一半
  const 正文 = '他把手按在舱门上，金属的凉意顺着掌心爬上来。'.repeat(60);
  const lines: string[] = [];
  for (let i = 1; i <= 30; i++) {
    lines.push('　　' + (i % 10 === 0 ? `第${i}节 喝一杯吧，放松下。` : `第${i}节 出发，莫苏克里克`));
    lines.push(正文);
  }
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.equal(r.chapters.length, 30, '单位就是「节」，那三条带句号的也是它自己的真标题');
  assert.ok(r.chapters.some((c) => c.title === '第10节 喝一杯吧，放松下。'), '真标题被吞了');
});


test('卷那一边同样只按归属判：外来标记的句子样行进不了卷', () => {
  const 正文 = '银幕亮起来之前，观众已经在下面吵成一片。'.repeat(60);
  const lines: string[] = [];
  for (let i = 1; i <= 10; i++) {
    lines.push(`第${i}卷 开拍`, 正文);
    if (i === 3) lines.push('　　第二部《示例书申》的票房表现，丝毫都不比第一部差，甚至表现得还更好。', 正文);
  }
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  const 卷名 = new Set(r.chapters.map((c) => c.volume).filter((v): v is string => !!v));
  assert.ok(![...卷名].some((v) => v.startsWith('第二部《')), '外来标记的正文句不该被当卷标记');
  assert.equal(r.chapters.length, 10);
});

test('一本书的卷标记全部是句子样时，这一批整个作废', () => {
  // 全库量过：295 本书的卷名全是正文句（其中《示例书》2428 章顶着
  // 「第二部分就是王冲自己主持考试，是针对所有止戈院成员的。」），
  // 它们都有真章结构——「整批都是句子」正是这种噪声的形状
  const 正文 = '银幕亮起来之前，观众已经在下面吵成一片。'.repeat(60);
  const 按部 = ['第一部，风起。', 正文, '第二部，云涌。', 正文, '第三部，归根。', 正文].join('\n');
  const r = parseChapters(Buffer.from(按部, 'utf8'), 'utf-8', BUILTIN_RULES);
  const 卷名 = new Set(r.chapters.map((c) => c.volume).filter((v): v is string => !!v));
  assert.ok(![...卷名].some((v) => v.includes('风起')), '整批都是句子的卷标记不该成为这本书的结构');
});

test('一批命中全是缩进的正文句时，这条规则整条作废', () => {
  const 正文 = '哨声一响，双方落位。'.repeat(60);
  // 第一行留给书名页——文件第 0 行按标题位算，不能拿它当命中
  const lines: string[] = ['篮球小说一部', 正文];
  for (let i = 1; i <= 12; i++) {
    lines.push(`　　第${(i % 4) + 1}节打完，两队打成${20 + i}平。`, 正文);
  }
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.equal(r.recognized, false, '全是正文句的命中集不该被当成目录');
});

test('章节单位取的是最多的那组标记，不是最少的', () => {
  // 「节」这一组里既有干净的短行（`第1节 天梯。`，没有逗号），也有整段比赛进程。
  // 单位是章（12 条）而不是节（2 条干净）——反过来取最小的那组，句子就全留下了
  const 正文 = '他弯腰系鞋带，场上已经在报阵容了。'.repeat(60);
  const lines: string[] = [];
  for (let i = 1; i <= 12; i++) {
    lines.push(`第${i}章 首发`, 正文);
    if (i <= 2) lines.push(`　　第${i}节 天梯。`, 正文);
    lines.push(`　　第${i}节打完，两队打成${20 + i}平，教练叫了暂停。`, 正文);
  }
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.equal(r.chapters.filter((c) => c.title.includes('打完')).length, 0, '句子样的「第N节…」一条都不该留下');
  assert.equal(r.chapters.length, 14, '章 12 条 + 干净短节 2 条');
});

test('只有句号、句中没有逗号的，不许判成正文句', () => {
  // 逗号那一半是刹车不是精度：全库量过，撤掉它只多判掉 758 条正文句，
  // 代价是《示例书》1810 章，它的 `standard` 命中被削一批后，
  // 下载站分页面的 `split-read` 反而赢了规则，整本目录换成另一套
  const 正文 = '屏幕上的字一行行滚过去，他一个字都没看进去。'.repeat(60);
  const lines: string[] = [];
  for (let i = 1; i <= 14; i++) {
    lines.push(`第${i}章 起`, 正文);
    if (i % 4 === 0) lines.push(`　　第${i}节天梯。`, 正文);
  }
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.equal(r.ruleName, 'standard');
  assert.ok(r.chapters.some((c) => c.title === '第4节天梯。'), '没有逗号的句号收尾行不许被吞');
});

test('「卷号 + 章号 + 长标题」这种写法，靠的是行里有「第N章」', () => {
  // 整本书都叫「第二卷 异界发家 第N章 …。」：行首标记是「卷」，句子形状齐全，
  // 全部缩进、前面不空行——保住它们的只有「整行里出现过第N章」那一道免检。
  // 撤掉它，这本书会整个掉进机械分段（目录变成「未识别章节 N」）
  const 正文 = '他把地图摊在膝上，就着月光辨认等高线。'.repeat(60);
  const lines: string[] = ['一部书', 正文];
  for (let i = 1; i <= 12; i++) {
    lines.push(`　　第二卷 异界发家 第${i}章 其实黑客就是偷萝卜，防御就是打地鼠。`, 正文);
  }
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.equal(r.recognized, true, '带章标记的长标题被全判成正文，整本掉进机械分段');
  assert.equal(r.chapters.filter((c) => c.title.includes('打地鼠')).length, 12);
});

test('缩进写、但前后空行隔开的行不算正文句——形状优先于归属', () => {
  // 这本篮球文里有几句「第N节 …。」既缩进、又是外来标记（按归属该判成正文句），
  // 但它们前后都空了行——排版上那就是挂在标题位上的东西。
  // 取向是宁可目录里多留几行噪声，也不吃掉一行看着像标题的：
  // 真实库里被这条判据去掉的 506 条抽样只有 1 条前面是空行，代价很小
  const 正文 = '炉子上的水开了，她先去把门闩插上。'.repeat(60);
  const lines: string[] = ['第一册 起风', ''];
  for (let i = 1; i <= 12; i++) {
    lines.push(`第${i}章 归途`, '', 正文, '');
    if (i % 2 === 0) {
      lines.push('', `　　第${i}节 她那句话，说得半截就收了。`, '', 正文, '');
    }
  }
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.equal(r.chapters.filter((c) => c.title.includes('说得半截就收了')).length, 6, '空行隔开的行被当正文吞了');
});

test('「正文：」是正文里的字段标签，不是章节标题', () => {
  // 一本 1660 万字节的书里 47 处信函/通稿模板是「标题：…／正文：…」，
  // 每一行「正文：」都被 standard 收成了章节；真实库里另有 20 本也存着这一章。
  // 判据：正文紧跟冒号就是字段名；真标题是「正文」单独成行，或「正文 第N章」。
  const 正文 = '他把信折好，放回抽屉里。'.repeat(60);
  const lines = [
    '第1章 起', 正文,
    '标题：告一段落',
    '正文：',
    '他说，算了。', 正文,
    '第2章 承', 正文,
    '正文: 附件三点', 正文,
    '第3章 转', 正文,
  ];
  const r = parseChapters(Buffer.from(lines.join('\n'), 'utf8'), 'utf-8', BUILTIN_RULES);
  assert.equal(r.ruleName, 'standard');
  assert.deepEqual(r.chapters.map((c) => c.title), ['第1章 起', '第2章 承', '第3章 转']);

  // 「正文」单独成行、「正文 第三章 …」这种还是标题——别把真标题一起挡掉
  const kept = parseChapters(
    Buffer.from(
      ['第1章 起', 正文, '正文', 正文, '第2章 承', 正文, '正文 第三章 龙虎旗牌', 正文].join('\n'),
      'utf8',
    ),
    'utf-8',
    BUILTIN_RULES,
  );
  assert.ok(kept.chapters.some((c) => c.title === '正文'), '单独一行的「正文」是真标题');
  assert.ok(kept.chapters.some((c) => c.title === '正文 第三章 龙虎旗牌'), '「正文 第N章」是真标题');
});
