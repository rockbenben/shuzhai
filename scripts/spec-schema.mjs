/**
 * **spec §11 里写到的表，必须真的存在。**
 *
 * `novel-manager-spec.md` 的 §11 标题就写着「**数据模型（建议）**」——
 * 它是需求正本里的一张**设计稿**，不是实况。这份文件里多出来的表和列，
 * AGENTS.md 明写着「别照 spec §11 抄」。
 *
 * ⚠️ **但「设计稿」不等于「可以乱写」**：spec 里提到的表**必须真的存在**。
 * 判据是**单向**的：
 *
 *   - **spec 写了、库里没有** → 报出来（那张表是编的，或者代码里改名了没同步）
 *   - **库里有、spec 没写** → **不管**（spec 是设计稿，实库在演进，这很正常）
 *
 * ⚠️ **为什么单向就够了**：实库 29 张表，spec §11 列 15 张。
 * 那多出来的 14 张（`app_setting` / `smart_shelf` / `highlight` / `highlight_tag` /
 * `delete_log` / `cover_fetch` / `shelf_member` / `reading_stats_day` /
 * `chapter_health` …）是后来加的，**spec 本来就是「建议」，不必追平**。
 * 反过来要是 spec 写了一张不存在的表，读它的人会照着找——**而那张表根本不存在**。
 *
 * ⚠️ **为什么现在才查**：之前没有一份 spec 与实库的对照，于是「别照抄」这句话
 * 靠人记着。它记在 AGENTS.md 的一行里，而那一行随时可能被压掉。
 *
 * 跑法：`node scripts/spec-schema.mjs`（在 `lint:ui` 里）
 */
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './repo-root.mjs';
import { openDb } from '../src/core/db.ts';

/**
 * 从 spec 的 §11 里取出它列的表名。
 *
 * ⚠️ **认的是 `名字(` 这种「表定义的行首」**——不是正文里提到表名的地方。
 * §11 是一段 SQL 草稿，每张表一行 `book(id, title, ...)`。
 */
export function spec里的表(spec) {
  const 节 = spec.split(/^## 11\./m)[1]?.split(/^## 12\./m)[0] ?? '';
  const 名 = [];
  for (const 行 of 节.split(/\r?\n/)) {
    // 表定义在行首（可能有缩进），后面紧跟一个左括号
    const m = /^\s*([a-z_][a-z0-9_]*)\s*\(/.exec(行);
    if (m && !名.includes(m[1])) 名.push(m[1]);
  }
  return 名;
}

const spec = readFileSync(join(ROOT, 'novel-manager-spec.md'), 'utf8');
const 写的 = spec里的表(spec);

const dir = mkdtempSync(join(tmpdir(), 'spec-schema-'));
const db = openDb(join(dir, 'library.db'));
let 实的 = [];
try {
  实的 = db
    .prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'")
    .all()
    .map((r) => String(r.name));
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}

/*
 * **自检**：合成一份假的 spec，尺子必须抓出那张不存在的表。
 *
 * ⚠️ **不能拿「这次没报」当自检**——那和「永远绿的断言」是同一个病。
 */
const 判表 = (写的表, 实的表) => 写的表.filter((t) => !实的表.includes(t));
if (判表(['book', '不存在的表'], ['book', 'chapter']).length !== 1) {
  console.error('✗ 自检没过：一张不存在的表没被抓出来');
  process.exit(2);
}
if (判表(['book'], ['book', 'chapter']).length !== 0) {
  console.error('✗ 自检没过：一张真存在的表被误报了');
  process.exit(2);
}
if (spec里的表('## 11. x\n\n```sql\nbook(id)\n```\n\n## 12. y').length !== 1) {
  console.error('✗ 自检没过：spec 里表名的解析坏了');
  process.exit(2);
}

if (!写的.length) {
  console.error('✗ 一张表都没从 spec §11 里解析出来——多半是那一节的写法变了，这条尺子空转了');
  process.exit(2);
}

const 没有 = 判表(写的, 实的);
if (没有.length) {
  for (const t of 没有) console.log(`⚠ spec §11 写了「${t}」，可库里没有这张表`);
  console.log(
    '\nspec §11 是**设计稿**，它多写的表不必追平实库（那是正常演进）；'
      + '\n但它写到的表**必须真的存在**——照着一张不存在的表去找，'
      + '那个人会以为那个功能没有。\n'
      + '代码里改了表名就来这儿改一下；这一张表真的不要了，从 spec §11 里删掉。',
  );
  process.exit(1);
}
console.log(
  `✔ spec §11 写到的 ${写的.length} 张表都真实存在`
    + `（实库 ${实的.length} 张，多出来的是后来加的，spec 是设计稿，不必追平）`,
);
