// 书籍字段「谁说了算」——官网补全能写哪些、什么条件下写。
//
// 起因是一条用户要求：**简介只有空着才能补**，非空的可能是用户自己写的，不该改。
// 这条规矩其实一直是代码里的行为（`enrich.applyCandidate` 的「只补空缺」），
// 但它散在四个 if 和两处 SQL 里，界面和文档上也没有一句话说清楚——于是每加一个
// 抓取字段（比如起点官方标签）都要重新讨论一遍「这个能不能覆盖」。
//
// 这个文件是那份约定的**唯一出处**：`enrich.ts` 按 `enrich` 这一列决定写不写，
// 编辑弹窗按它生成那句给用户看的说明，测试按它验。加字段 = 在这里加一行。
//
// 三类来源：
//   - user    ：只有用户 / 扫描解析会写，**官网补全从不碰**（书名、别名、备注、
//               本地章数、评分短评、阅读状态）
//   - site    ：官网可以补，但**只在空着（或未知）的时候补**；用户填过就算非空，
//               以后任何一轮补全都不许改（简介、作者、分类、标签、封面、连载状态、
//               来源站点、在线地址）
//   - derived ：自动派生（字数、章节数），补全不碰
//
// ⚠️ **不要为了「抓得更全」把某个 site 字段改成「有就覆盖」**：用户手写的简介、
// 自己设的分类、上传的封面都可能是他真正想留下的那一份，覆盖了还看不出来。

export type FieldOrigin = 'user' | 'site' | 'derived';

/**
 * 官网补全对这类字段的写法规矩：
 *   - never             ：从不写
 *   - fill-empty        ：空着才写，非空不动
 *   - fill-unknown      ：只有值是「未知」才写（连载状态这类有默认值的）
 *   - fill-empty-if-none：集合字段，一个都没有才写（标签）
 *   - append            ：追加，不顶替已有的（在线地址：保留用户设的主地址）
 */
export type EnrichRule = 'never' | 'fill-empty' | 'fill-unknown' | 'fill-empty-if-none' | 'append';

export interface BookFieldPolicy {
  /** 和代码里用的字段名一致（候选 / 表列） */
  key: string;
  /** 界面上叫它什么 */
  label: string;
  origin: FieldOrigin;
  enrich: EnrichRule;
}

/**
 * 书籍资料的字段归属。**顺序就是界面上说明那句话的顺序**。
 *
 * 阅读记录（评分 / 短评 / 阅读状态）和书签、划线虽然不在 book 表里，也一并列上——
 * 用户问的是「哪些字段」，不是「哪些列」。
 */
export const BOOK_FIELDS: BookFieldPolicy[] = [
  { key: 'title', label: '书名', origin: 'user', enrich: 'never' },
  { key: 'author', label: '作者', origin: 'site', enrich: 'fill-empty' },
  { key: 'aliases', label: '别名', origin: 'user', enrich: 'never' },
  { key: 'intro', label: '简介', origin: 'site', enrich: 'fill-empty' },
  { key: 'category', label: '分类', origin: 'site', enrich: 'fill-empty' },
  { key: 'tags', label: '标签', origin: 'site', enrich: 'fill-empty-if-none' },
  { key: 'cover', label: '封面', origin: 'site', enrich: 'fill-empty' },
  { key: 'serial_status', label: '连载状态', origin: 'site', enrich: 'fill-unknown' },
  { key: 'source_site', label: '来源站点', origin: 'site', enrich: 'fill-empty' },
  { key: 'url', label: '在线地址', origin: 'site', enrich: 'append' },
  { key: 'note', label: '备注', origin: 'user', enrich: 'never' },
  { key: 'chapter_count_override', label: '本地章数', origin: 'user', enrich: 'never' },
  { key: 'rating', label: '评分', origin: 'user', enrich: 'never' },
  { key: 'comment', label: '短评', origin: 'user', enrich: 'never' },
  { key: 'reading_status', label: '阅读状态', origin: 'user', enrich: 'never' },
  { key: 'word_count', label: '字数', origin: 'derived', enrich: 'never' },
  { key: 'chapter_count', label: '章节数', origin: 'derived', enrich: 'never' },
];

/** 字段的补全规矩。认不出就抛——新加字段却忘了登记，会在第一条候选上暴露 */
export function enrichRuleOf(key: string): EnrichRule {
  const row = BOOK_FIELDS.find((f) => f.key === key);
  if (!row) throw new Error(`没有登记字段归属：${key}（见 core/book-fields.ts）`);
  return row.enrich;
}

/**
 * 这一次能不能由官网写？
 *
 * - `present`：本地这个字段已经有值（用户写的和上一轮抓来的都算）
 * - `unknown`：值是占位/未知（连载状态）
 * - `emptyCollection`：集合里一个都没有（标签）
 */
export function mayEnrich(
  rule: EnrichRule,
  state: { present?: boolean; unknown?: boolean; emptyCollection?: boolean } = {},
): boolean {
  switch (rule) {
    case 'never':
      return false;
    case 'fill-empty':
      return !state.present;
    case 'fill-unknown':
      return state.unknown === true;
    case 'fill-empty-if-none':
      return state.emptyCollection === true;
    case 'append':
      return true;
  }
}

/** 编辑弹窗里那几句说明：官网只补空着哪些、哪些只由用户决定 */
export function enrichPolicyNotes(): string[] {
  const labels = (pick: (f: BookFieldPolicy) => boolean) =>
    BOOK_FIELDS.filter(pick).map((f) => f.label).join('、');
  const site = labels((f) => f.enrich !== 'never');
  const user = labels((f) => f.origin === 'user');
  return [
    `联网补全只会补空着的：${site}；你填过的不会被覆盖。`,
    `${user}只由你决定，补全不会碰。`,
    '标签只在这本书一个标签都没有时由官网补上；已经打了标签的书不会再加。',
  ];
}
