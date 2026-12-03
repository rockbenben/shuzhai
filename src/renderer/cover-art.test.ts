/**
 * 占位封面（「书斋丛书」装帧系统）的全部可测不变式：
 * 确定性、六匹书衣分布、WCAG AA 对比度、拉丁/数字交由浏览器自然断行、
 * 字号单调性、不溢出、无单字孤行、真实书名可读性门槛。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  书衣,
  书衣列表,
  书衣色,
  版式参数,
  选书衣,
  版式字号,
  最多字数,
  封面文字,
  匀分段,
  封面装帧,
} from './cover-art.ts';

function hexRgb(h: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(hexRgb(a)), luminance(hexRgb(b))].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('同一本书永远得到相同的书衣、字号与拆行结果', () => {
  const a = 封面装帧('两京旧事');
  const b = 封面装帧('两京旧事');
  assert.deepEqual(a, b);
  assert.equal(书衣色('两京旧事'), a.cloth.bg);
  assert.ok(书衣.includes(a.cloth.bg));
});

test('样本书名在六匹书衣间均匀散开', () => {
  const titles = [
    '惊蛰', '孤舟', '旧山河', '两京旧事', '长夜将尽', '青山远黛',
    '风雪夜归人', '长安十二时辰', '江畔独步寻花', '山居秋暝记',
    '云深不知处', '寒江孤影录', '春风吹又生', '青史几行名',
    '红楼梦', '水浒传', '西游记', '三国演义', '儒林外史', '聊斋志异',
    '世说新语', '东京梦华录', '浮生六记', '陶庵梦忆', '阅微草堂笔记',
    '人间词话',
  ];
  const cloths = new Set(titles.map((t) => 封面装帧(t).cloth.id));
  assert.equal(书衣列表.length, 6);
  assert.equal(cloths.size, 6, `26 本书只落到 ${cloths.size} 匹书衣上`);
});

test('空书名不炸，且返回合法装帧', () => {
  const art = 封面装帧('');
  assert.ok(书衣.includes(art.cloth.bg));
  assert.equal(art.text, '');
});

test('六匹书衣的文字对比度全过 WCAG AAA', () => {
  for (const cloth of 书衣列表) {
    const cr = contrastRatio(cloth.ink, cloth.bg);
    assert.ok(cr >= 7, `${cloth.name}(${cloth.id}) 文字对比度 ${cr.toFixed(2)} < 7`);
  }
});

test('带拉丁字母或数字的书名交回浏览器自然断行，不按字数强切', () => {
  for (const title of ['一本PDF电子书', '一本EPUB电子书', 'The Hobbit 霍比特人', '2024年度精选', 'TypeScript指南']) {
    const art = 封面装帧(title);
    assert.equal(art.lines, null, `${title} 应由浏览器自然折行，而非按字数强切`);
  }
});

test('字号随字数单调不增，且封在上下限内', () => {
  let prev = Infinity;
  for (let n = 1; n <= 60; n++) {
    const s = 版式字号(n);
    assert.ok(s <= 版式参数.maxSize && s >= 版式参数.minSize, `${n}字 字号 ${s} 越界`);
    assert.ok(s <= prev, `${n}字 字号 ${s} 大于 ${n - 1}字的 ${prev}`);
    prev = s;
  }
});

test('满容范围内排得下，行列不超出可用版心', () => {
  const g = 版式参数;
  const limit = 最多字数();
  for (let n = 1; n <= limit; n++) {
    const s = 版式字号(n);
    const perRow = Math.floor(g.usableW / (g.charFactor * s));
    assert.ok(perRow >= 1);
    const rows = Math.ceil(n / perRow);
    assert.ok(g.lineFactor * rows * s <= g.usableH + 1e-9, `${n}字 行高超限`);
  }
});

test('真实书库常见字数在最小卡片（131px）上都读得清，且 29 字长书名永不截断', () => {
  const minPx = (n: number) => 版式字号(n) * 1.31;
  assert.ok(minPx(4) >= 20, `4字 ${minPx(4).toFixed(1)}px < 20`);
  assert.ok(minPx(7) >= 20, `7字 ${minPx(7).toFixed(1)}px < 20`);
  assert.ok(minPx(10) >= 17, `10字 ${minPx(10).toFixed(1)}px < 17`);
  assert.ok(minPx(20) >= 14, `20字 ${minPx(20).toFixed(1)}px < 14`);
  assert.ok(minPx(29) >= 14, `29字 ${minPx(29).toFixed(1)}px < 14`);
  assert.ok(最多字数() >= 29, `最多字数 ${最多字数()} < 29`);

  const longCjk = '这本书名字特别长长长长长长长长长长长长长长长长到二十九个字';
  assert.equal([...longCjk].length, 29);
  const cjkArt = 封面装帧(longCjk);
  assert.equal(cjkArt.text, longCjk, '29字纯中文书名不该被截断');

  const longMixed = 'TheHobbit霍比特人全集典藏版2026精装纪念典藏本';
  assert.equal([...longMixed].length, 29);
  const mixedArt = 封面装帧(longMixed);
  assert.equal(mixedArt.text, longMixed, '29字混排书名也不该被截断');
});

test('超过最大容量的书名自己截掉并补省略号', () => {
  const max = 最多字数();
  const over = '书'.repeat(max + 10);
  const out = 封面文字(over);
  assert.equal([...out].length, max);
  assert.ok(out.endsWith('…'));
});

test('纯中文书名不甩出单字孤行，且首行最长', () => {
  const g = 版式参数;
  const limit = 最多字数();
  for (let n = 2; n <= limit; n++) {
    const s = 版式字号(n);
    const cap = Math.floor(g.usableW / (g.charFactor * s));
    const text = '书'.repeat(n);
    const parts = 匀分段(text, cap);
    assert.equal(parts.join(''), text);
    assert.ok(parts.length === 1 || [...parts[parts.length - 1]].length >= 2,
      `${n}字 末行只剩 1 字：${parts.map((p) => [...p].length).join('+')}`);
    assert.ok([...parts[0]].length >= [...parts[parts.length - 1]].length);
    assert.ok(Math.max(...parts.map((p) => [...p].length)) <= cap);
  }
  assert.equal(选书衣('示例书').bg, 书衣色('示例书'));
});
