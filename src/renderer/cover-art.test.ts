/**
 * 占位封面（「书斋丛书」装帧系统）的全部可测不变式：
 * 确定性、八匹书衣与四种版式分布、WCAG AA 对比度、浅纸不叠白签、
 * 拉丁/数字强制横排、字号单调性、不溢出、无孤列/孤行、真实书名可读性门槛。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  书衣,
  书衣列表,
  书衣色,
  签纸底,
  签纸墨,
  深腰纸墨,
  版式参数,
  选书衣,
  选版式,
  版式字号,
  最多字数,
  封面文字,
  匀分段,
  封面装帧,
  type CoverStyle,
} from './cover-art.ts';

const ALL_STYLES: CoverStyle[] = ['slip', 'frame', 'band', 'press'];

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

test('同一本书永远得到相同的书衣、版式、字号与拆行结果', () => {
  const a = 封面装帧('两京旧事');
  const b = 封面装帧('两京旧事');
  assert.deepEqual(a, b);
  assert.equal(书衣色('两京旧事'), a.cloth.bg);
  assert.ok(书衣.includes(a.cloth.bg));
});

test('样本书名在八匹书衣与四种版式间均匀散开', () => {
  const titles = [
    '惊蛰', '孤舟', '旧山河', '两京旧事', '长夜将尽', '青山远黛',
    '风雪夜归人', '长安十二时辰', '江畔独步寻花', '山居秋暝记',
    '云深不知处', '寒江孤影录', '春风吹又生', '青史几行名',
    '红楼梦', '水浒传', '西游记', '三国演义', '儒林外史', '聊斋志异',
    '世说新语', '东京梦华录', '浮生六记', '陶庵梦忆', '阅微草堂笔记',
    '人间词话',
  ];
  const cloths = new Set(titles.map((t) => 封面装帧(t).cloth.id));
  const styles = new Set(titles.map((t) => 封面装帧(t).style));
  assert.ok(cloths.size >= 6, `26 本书只落到 ${cloths.size} 匹书衣上`);
  assert.equal(styles.size, 4, `四种版式未全部出现：${[...styles].join(', ')}`);
});

test('空书名不炸，且返回合法装帧', () => {
  const art = 封面装帧('');
  assert.ok(书衣.includes(art.cloth.bg));
  assert.ok(ALL_STYLES.includes(art.style));
  assert.equal(art.text, '');
});

test('八匹书衣与纸签/腰封纸带的文字对比度全过 WCAG AA', () => {
  for (const cloth of 书衣列表) {
    const cr = contrastRatio(cloth.ink, cloth.bg);
    assert.ok(cr >= 4.5, `${cloth.name}(${cloth.id}) 文字对比度 ${cr.toFixed(2)} < 4.5`);
    if (cloth.light) {
      const bandCr = contrastRatio(深腰纸墨, cloth.band);
      assert.ok(bandCr >= 4.5, `${cloth.name} 腰封对比度 ${bandCr.toFixed(2)} < 4.5`);
    }
  }
  const slipCr = contrastRatio(签纸墨, 签纸底);
  assert.ok(slipCr >= 12, `签纸对比度 ${slipCr.toFixed(2)} < 12`);
});

test('浅色宣纸本绝不落到白签版式（slip）', () => {
  const lightCloths = 书衣列表.filter((c) => c.light);
  assert.equal(lightCloths.length, 2);
  for (let i = 0; i < 100; i++) {
    const title = `浅纸书名示例${String.fromCodePoint(0x4e00 + i)}`;
    for (const cloth of lightCloths) {
      assert.notEqual(选版式(title, cloth), 'slip', `${title} 在浅纸 ${cloth.name} 上选了 slip`);
    }
  }
});

test('带拉丁字母或数字的书名一律走横排（band / press）且交回浏览器自然断行', () => {
  for (const title of ['一本PDF电子书', '一本EPUB电子书', 'The Hobbit 霍比特人', '2024年度精选', 'TypeScript指南']) {
    const art = 封面装帧(title);
    assert.equal(art.vertical, false, `${title} 不该走竖排`);
    assert.ok(art.style === 'band' || art.style === 'press', `${title} 选到了 ${art.style}`);
    assert.equal(art.lines, null, `${title} 应由浏览器自然折行，而非按字数强切`);
  }
});

test('每种版式下字号随字数单调不增，且封在各自上下限内', () => {
  for (const style of ALL_STYLES) {
    const g = 版式参数[style];
    let prev = Infinity;
    for (let n = 1; n <= 60; n++) {
      const s = 版式字号(style, n);
      assert.ok(s <= g.maxSize && s >= g.minSize, `${style} ${n}字 字号 ${s} 越界`);
      assert.ok(s <= prev, `${style} ${n}字 字号 ${s} 大于 ${n - 1}字的 ${prev}`);
      prev = s;
    }
  }
});

test('每种版式在满容范围内排得下，行列不超出可用版心', () => {
  for (const style of ALL_STYLES) {
    const g = 版式参数[style];
    const limit = 最多字数(style);
    for (let n = 1; n <= limit; n++) {
      const s = 版式字号(style, n);
      if (g.vertical) {
        const perCol = Math.floor(g.usableH / s);
        assert.ok(perCol >= 1);
        const cols = Math.ceil(n / perCol);
        assert.ok(g.lineFactor * cols * s <= g.usableW + 1e-9, `${style} ${n}字 列宽超限`);
      } else {
        const perRow = Math.floor(g.usableW / (g.charFactor * s));
        assert.ok(perRow >= 1);
        const rows = Math.ceil(n / perRow);
        assert.ok(g.lineFactor * rows * s <= g.usableH + 1e-9, `${style} ${n}字 行高超限`);
      }
    }
  }
});

test('真实书库常见字数在最小卡片（131px）上都读得清，且 29 字长书名永不截断', () => {
  const minPx = (style: CoverStyle, n: number) => 版式字号(style, n) * 1.31;
  for (const style of ALL_STYLES) {
    assert.ok(minPx(style, 4) >= 20, `${style} 4字 ${minPx(style, 4).toFixed(1)}px < 20`);
    assert.ok(minPx(style, 7) >= 20, `${style} 7字 ${minPx(style, 7).toFixed(1)}px < 20`);
    assert.ok(minPx(style, 10) >= 17, `${style} 10字 ${minPx(style, 10).toFixed(1)}px < 17`);
  }
  for (const style of ['frame', 'press'] as CoverStyle[]) {
    assert.ok(minPx(style, 20) >= 14, `${style} 20字 ${minPx(style, 20).toFixed(1)}px < 14`);
    assert.ok(minPx(style, 29) >= 14, `${style} 29字 ${minPx(style, 29).toFixed(1)}px < 14`);
    assert.ok(最多字数(style) >= 29, `${style} 最多字数 ${最多字数(style)} < 29`);
  }
  const longCjk = '这本书名字特别长长长长长长长长长长长长长长长长到二十九个字';
  assert.equal([...longCjk].length, 29);
  const cjkArt = 封面装帧(longCjk);
  assert.equal(cjkArt.text, longCjk, '29字纯中文书名不该被截断');

  const longMixed = 'TheHobbit霍比特人全集典藏版2026精装纪念典藏本';
  assert.equal([...longMixed].length, 29);
  const mixedArt = 封面装帧(longMixed);
  assert.equal(mixedArt.text, longMixed, '29字混排书名也不该被截断');
});

test('超过版式最大容量的书名自己截掉并补省略号', () => {
  for (const style of ALL_STYLES) {
    const max = 最多字数(style);
    const over = '书'.repeat(max + 10);
    const out = 封面文字(over, style);
    assert.equal([...out].length, max);
    assert.ok(out.endsWith('…'));
  }
});

test('纯中文书名在四种版式下均不甩出单字孤列或孤行，且首段最长', () => {
  for (const style of ALL_STYLES) {
    const g = 版式参数[style];
    const limit = 最多字数(style);
    for (let n = 2; n <= limit; n++) {
      const s = 版式字号(style, n);
      const cap = g.vertical
        ? Math.floor(g.usableH / s)
        : Math.floor(g.usableW / (g.charFactor * s));
      const text = '书'.repeat(n);
      const parts = 匀分段(text, cap);
      assert.equal(parts.join(''), text);
      assert.ok(parts.length === 1 || [...parts[parts.length - 1]].length >= 2,
        `${style} ${n}字 末段只剩 1 字：${parts.map((p) => [...p].length).join('+')}`);
      assert.ok([...parts[0]].length >= [...parts[parts.length - 1]].length);
      assert.ok(Math.max(...parts.map((p) => [...p].length)) <= cap);
    }
  }
  // 验证 选书衣 本身在测试中也得到直接覆盖
  assert.equal(选书衣('示例书').bg, 书衣色('示例书'));
});
