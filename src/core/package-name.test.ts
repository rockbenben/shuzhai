/**
 * **`package.json` 的 `name` 是数据目录名，碰它就是数据事故。**
 *
 * `name` 是 `shuzhai`，库在 `%APPDATA%\shuzhai\library.db`。`app.getPath('userData')`
 * 取的就是它（`package.json` 里**没有** `productName`，Electron 落回 `name`），
 * 动它等于换目录：应用会在一个**空目录**里重新开张，书没了、封面没了、
 * **阅读进度和书签也没了**（铁律 3，重扫恢复不了）。
 *
 * 用户看到的是「书库消失」，而应用自己一句错都不报——它只是开了个新库。
 *
 * **为什么这条要有测试**：这一条**曾经只有一段注释守着**，
 * 而 `scripts/verify-release.mjs` 那句 `pkg.name` 断言**只在发版时跑**——
 * CI 的 commit 闸门（`npm test` / `typecheck` / `lint:ui`）一道都不碰它。
 * 也就是说把它改成 `shuzhai2`，四道闸门全绿，要等到下一次发版才炸，
 * 而那时候用户的书库已经搬过一次家了。
 *
 * **那一道发版时的断言留着**：它是最后一道网。
 * 这里补的是**每一次提交**都跑的那一道。
 *
 * ⚠️ **别拿 `productName` 来「修」产物名**：`electron-builder.yml` 的
 * `artifactName` 模板走 `${name}`，改模板就行（`artifact-name.test.ts` 钉着）。
 * `productName` / `shortcutName` / 窗口标题 / `<title>` / `nav-brand` 那些是
 * **用户看得见的名字**，随便改。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  name?: string;
  productName?: string;
};

/**
 * 判据本身。抽成函数**只为一件事**：自检能拿合成的坏例子喂它
 * （同 `artifact-name.test.ts`——一条永远绿的断言等于没有断言）。
 */
export function 数据目录名(p: { name?: string }): string {
  return String(p.name ?? '');
}

test('package.json 的 name 必须是 shuzhai——它就是 %APPDATA%\\shuzhai', () => {
  const 名 = 数据目录名(pkg);
  assert.equal(
    名,
    'shuzhai',
    `name 改成「${名}」等于把用户的书库搬到一个空目录：`
      + `阅读进度、书签、划线全没了（铁律 3，重扫恢复不了），`
      + `而应用一句错都不报——它只是开了个新库。`
      + `真要搬，先写迁移（src/main/migrate-userdata.ts，由 main.ts 在 openDb 之前调）。`,
  );
});

test('package.json 里不许有 productName——它会盖掉 name 决定数据目录', () => {
  // Electron 的 `app.getName()` / `app.getPath('userData')` 在 package.json
  // 有 `productName` 时用它，没有才落回 `name`。所以**加一个 productName
  // 和改 name 一样危险**，而且更隐蔽——它长得像个纯显示字段。
  assert.equal(
    pkg.productName,
    undefined,
    'package.json 里出现 productName 会让 Electron 用它当 app 名，'
      + '于是 userData 变成那个名字的目录——等于换目录。'
      + '显示名写在 electron-builder.yml 的 productName / shortcutName 里，那两处不参与路径。',
  );
});

test('自检：合成一份改过名的，判据要认出来', () => {
  // 改错了以后长什么样——写在这儿，免得下一个人以为这条是走过场的
  assert.equal(数据目录名({ name: 'shuzhai' }), 'shuzhai');
  assert.notEqual(数据目录名({ name: 'shuzhai2' }), 'shuzhai');
  assert.notEqual(数据目录名({ name: 'ShuZhai' }), 'shuzhai');
  assert.notEqual(数据目录名({}), 'shuzhai');
});
