import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOK_FIELDS, enrichPolicyNotes, enrichRuleOf, mayEnrich } from './book-fields.ts';

test('字段归属表：key/label 不重复，官网字段和用户字段的规矩不能互相矛盾', () => {
  const keys = BOOK_FIELDS.map((f) => f.key);
  assert.equal(new Set(keys).size, keys.length, '同一个 key 登记了两次');
  const labels = BOOK_FIELDS.map((f) => f.label);
  assert.equal(new Set(labels).size, labels.length, '两个字段在界面上同名');

  for (const f of BOOK_FIELDS) {
    if (f.origin === 'site') assert.notEqual(f.enrich, 'never', `${f.label} 是官网字段，却不许官网写`);
    if (f.origin === 'user') assert.equal(f.enrich, 'never', `${f.label} 是用户字段，官网却会写`);
    if (f.origin === 'derived') assert.equal(f.enrich, 'never', `${f.label} 是派生字段，官网却会写`);
  }
});

test('简介的规矩是「只在空着时补」——非空可能是用户自己写的', () => {
  assert.equal(enrichRuleOf('intro'), 'fill-empty');
  assert.equal(mayEnrich('fill-empty', { present: false }), true);
  assert.equal(mayEnrich('fill-empty', { present: true }), false, '用户写过的简介一个字段都不许动');
});

test('用户专属字段官网一律不写（哪怕本地空着）', () => {
  for (const key of ['title', 'aliases', 'note', 'chapter_count_override', 'rating', 'comment', 'reading_status']) {
    assert.equal(enrichRuleOf(key), 'never', key);
    assert.equal(
      mayEnrich(enrichRuleOf(key), { present: false, unknown: true, emptyCollection: true }),
      false,
      `${key} 连空着都不许官网写`,
    );
  }
});

test('连载只补未知；标签只在没有标签时补；在线地址只追加', () => {
  assert.equal(enrichRuleOf('serial_status'), 'fill-unknown');
  assert.equal(mayEnrich('fill-unknown', { unknown: true }), true);
  assert.equal(mayEnrich('fill-unknown', { unknown: false }), false, '用户标过的连载状态不许盖');

  assert.equal(enrichRuleOf('tags'), 'fill-empty-if-none');
  assert.equal(mayEnrich('fill-empty-if-none', { emptyCollection: true }), true);
  assert.equal(mayEnrich('fill-empty-if-none', { emptyCollection: false }), false, '已有标签的书不再追加官网标签');

  assert.equal(enrichRuleOf('url'), 'append');
  assert.equal(mayEnrich('append'), true, '地址是追加的，由 addLink 保证不顶替主地址');
});

test('没登记的字段要抛——新字段不能悄悄绕过归属表', () => {
  assert.throws(() => enrichRuleOf('no_such_field'), /没有登记字段归属/);
});

test('编辑弹窗的说明从同一张表生成，加字段不会漏改', () => {
  const lines = enrichPolicyNotes();
  assert.equal(lines.length, 3);
  assert.match(lines[0], /简介/, '官网那句话要提到简介');
  assert.match(lines[0], /你填过的不会被覆盖/);
  assert.match(lines[1], /书名/, '用户那句话要提到书名');
  assert.match(lines[2], /标签/);
});
