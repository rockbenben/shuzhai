/**
 * **钉住 `.desktop-policy.json` 的形状。**
 *
 * 那份文件是本仓库里**唯一一份机器读的取舍声明**：只发 windows-x64、
 * 安装包不签名、安装向导固定中文——三条偏离，各带 `reason` + `revisitWhen`。
 *
 * ⚠️ **它以前只有文字守着，而它已经错过一次**：
 * 「中文向导」那条的 `rule` 原来填成了 `nsis-installer-language`，
 * 而巡检认的是 `installer-ui-language`——**巡检认不出来，就等于这条声明不存在**。
 * 那次是靠「巡检重新报成漂移」发现的，而**巡检不在仓库里**（是仓库设置那侧的事）。
 *
 * 所以仓库侧得自己有一把尺子：
 *
 *   1. `rule` 必须是巡检认识的那几个 id 之一（填一句自己发明的描述等于什么都没接受）
 *   2. 每条必须带 `reason`（为什么这么取舍）
 *   3. 每条必须带 `revisitWhen`（什么条件下该重新考虑）
 *
 * ⚠️ **`value` 是可选的**：有些偏离是一条「不做」，没有值（不签名）；
 * 有些是一条「做这个」，有值（只发哪个平台 / 向导什么语言）。
 *
 * ⚠️ **AGENTS.md 里那份是给人看的，`.desktop-policy.json` 是工具读的那份**——
 * 两边说不一样时以文件为准。这把尺子查的是**文件**。
 *
 * 跑法：`node scripts/desktop-policy.mjs`（在 `lint:ui` 里）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './repo-root.mjs';

/**
 * 巡检认识的那几个发现 id。
 *
 * ⚠️ **这张表是判据，不是白名单**——填一个表外的 id，巡检认不出来，
 * 那条声明就等于没写（`nsis-installer-language` 那次就是这样）。
 * **真要加一类新的偏离，先让巡检那边认识那个 id，再来加这一行。**
 */
const 合法id = new Set(['platforms', 'windows-unsigned', 'installer-ui-language']);

const 路径 = join(ROOT, '.desktop-policy.json');
const 文件 = JSON.parse(readFileSync(路径, 'utf8'));

/**
 * 判据本身。抽成函数**只为一件事**：自检能拿合成的坏例子喂它。
 */
export function 判策略(文件) {
  const 坏 = [];
  const 条 = 文件?.deviations;
  if (!Array.isArray(条)) {
    return ['这个文件里没有 deviations 数组——巡检读的就是它，形状变了等于全部失效'];
  }
  for (const d of 条) {
    const 哪 = d.rule ? `「${d.rule}」` : '（没有 rule）';
    if (!合法id.has(d.rule)) {
      坏.push(`${哪} 的 rule 不在巡检认识的 id 里（${[...合法id].join(' / ')}）——巡检认不出来，这条声明等于没写`);
    }
    if (typeof d.reason !== 'string' || !d.reason.trim()) {
      坏.push(`${哪} 缺 reason——为什么这么取舍没人说得清，这条就只是一句「就这么着」`);
    }
    if (typeof d.revisitWhen !== 'string' || !d.revisitWhen.trim()) {
      坏.push(`${哪} 缺 revisitWhen——什么条件下该重新考虑没写，这条就永远不会被翻出来`);
    }
  }
  return 坏;
}

const 坏 = 判策略(文件);
if (坏.length) {
  for (const b of 坏) console.log(`⚠ .desktop-policy.json  ${b}`);
  console.log(
    '\n那份文件是**唯一一份机器读的取舍声明**——巡检读的就是它。'
      + '\n`rule` 填的是巡检那条发现的 id，填一句自己发明的描述等于什么都没接受'
      + '（`nsis-installer-language` 那次就错过一回）；'
      + '\n每条都要带 `reason` 和 `revisitWhen`，缺一个巡检就会重新报成漂移。',
  );
  process.exit(1);
}
console.log(`✔ .desktop-policy.json 的 ${文件.deviations.length} 条偏离都合格（id 合法 + 有 reason + 有 revisitWhen）`);
